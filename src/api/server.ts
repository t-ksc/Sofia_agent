import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { SofiaAgent } from "../agent/core.js";
import type { AgentDependencies } from "../agent/types.js";
import type { DesktopCapability } from "../desktop/types.js";
import type { AgentRunInput, AgentRunResponse, AgentRunStatus, SofiaApiConfig } from "./types.js";
import { UsageLimiter } from "./usage.js";
import { idempotencyFingerprint } from "./idempotency.js";
import { handleDiscordInteractionHttpRequest } from "../integrations/messaging/discord-http-route.js";
import { validateAgentRunInput } from "./validation.js";
import type { RunRecord } from "./run-record-store.js";
import { CronScheduler, type CronScheduleInput } from "../brain/cron-scheduler.js";
import { createUserMemoryEntry, type UserMemoryKind } from "../brain/user-memory.js";
import { ArmyService, ArmyConflictError, ArmyValidationError } from "../army/army-service.js";
import type { ArmyCreateInput, ArmyUpdateInput } from "../army/types.js";
import type { ArmyRunService } from "../army/army-run-service.js";
import type { ArmyCollaborationService } from "../army/army-collaboration.js";
import { browserScreenshotStore } from "../browser/screenshot-store.js";
import { createApiApprovalAdapter } from "../integrations/messaging/api-approval-adapter.js";
import { brainTimeoutMs } from "../brain/inference-limits.js";
import { attachHttpServerGuards } from "../platform/socket-guard.js";
import { appendMediaContext, defaultImageTask, ingestApiImages } from "../media/ingest.js";
import type { ChatImage } from "../models/types.js";
import { currentRuntimeHealth } from "../watchdog/runtime-watchdog.js";
import { getAssistantScheduler } from "../scheduler/runtime.js";
import { handleAssistantChat } from "../scheduler/commands.js";

async function prepareApiMedia(input: AgentRunInput): Promise<{ task: string; context?: string; images?: ChatImage[] }> {
  const media = await ingestApiImages(input.images);
  const task = defaultImageTask(input.task, media) || input.task;
  const context = appendMediaContext(
    input.context !== undefined ? (typeof input.context === "string" ? input.context : JSON.stringify(input.context)) : undefined,
    media,
  );
  return {
    task,
    ...(context ? { context } : {}),
    ...(media.images.length ? { images: media.images } : {}),
  };
}

function createPausableTimeout(timeoutMs: number, onTimeout: () => void) {
  let remaining = timeoutMs;
  let startedAt = Date.now();
  let paused = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = () => {
    timer = setTimeout(onTimeout, Math.max(1, remaining));
    startedAt = Date.now();
  };
  arm();
  return {
    pause() {
      if (paused) return;
      paused = true;
      if (timer) clearTimeout(timer);
      remaining = Math.max(1, remaining - (Date.now() - startedAt));
    },
    resume() {
      if (!paused) return;
      paused = false;
      arm();
    },
    clear() {
      if (timer) clearTimeout(timer);
    },
  };
}

interface ActiveRun {
  id: string;
  status: AgentRunStatus;
  result?: AgentRunResponse["result"];
  error?: string;
  controller: AbortController;
  createdAt: number;
  updatedAt: number;
  ownerKeyId: string;
  desktopCapabilities: DesktopCapability[];
  brainRunId?: string;
  /** Hashed owner-scoped idempotency key; raw client key is never persisted. */
  idempotencyId?: string;
  requestFingerprint?: string;
}

function headers(origin: string | undefined, config: SofiaApiConfig) {
  const allowed = config.allowedOrigins;
  const allowOrigin =
    allowed?.includes("*")
      ? "*"
      : origin && allowed?.includes(origin)
        ? origin
        : undefined;
  return {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...(allowOrigin ? { "access-control-allow-origin": allowOrigin } : {}),
    "access-control-allow-headers": "authorization, content-type, idempotency-key",
    "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
    "access-control-expose-headers": "retry-after",
    vary: "Origin",
  };
}

function json(res: ServerResponse, status: number, body: unknown, origin: string | undefined, config: SofiaApiConfig) {
  res.writeHead(status, headers(origin, config));
  res.end(JSON.stringify(body));
}

async function body(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const b = Buffer.from(chunk as Buffer);
    size += b.length;
    if (size > maxBytes) throw new Error("Request body too large.");
    chunks.push(b);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function authenticate(req: IncomingMessage, config: SofiaApiConfig) {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  // Reject inherited object properties and malformed scope values.
  if (!token || !Object.prototype.hasOwnProperty.call(config.apiKeys, token)) return null;
  const scopes = config.apiKeys[token];
  if (!Array.isArray(scopes) || !scopes.every((scope) => typeof scope === "string")) return null;
  return { keyId: createHash("sha256").update(token).digest("hex").slice(0, 32), scopes };
}

function desktopCapabilitiesFromScopes(scopes: readonly string[]): DesktopCapability[] {
  const mapping: Record<string, DesktopCapability> = {
    "desktop:discover": "system:discover",
    "desktop:workspace:list": "workspace:list",
    "desktop:workspace:read": "workspace:read",
    "desktop:workspace:write": "workspace:write",
    "desktop:process:execute": "process:execute",
  };
  return [...new Set(scopes.map((scope) => mapping[scope]).filter((capability): capability is DesktopCapability => capability !== undefined))];
}

function normalizeContext(context: AgentRunInput["context"]): string | undefined {
  if (context === undefined) return undefined;
  return typeof context === "string" ? context : JSON.stringify(context);
}

function normalizeAcceptanceCriteria(input: AgentRunInput["acceptanceCriteria"]): import("../brain/types.js").AcceptanceCriterion[] | undefined {
  return input?.map((criterion) => ({
    id: criterion.id,
    description: criterion.description,
    probe: criterion.probe,
    evaluate: (value: unknown) => ({
      passed: Boolean((value as { passed?: unknown })?.passed),
      detail: "API acceptance probe",
    }),
  }));
}

function integerSetting(
  name: string,
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new Error("Invalid Sofia API configuration: " + name + " must be an integer between " + minimum + " and " + maximum + ".");
  }
  return resolved;
}

function pathId(url: string): string | null {
  const match = url.match(/^\/v1\/agent\/runs\/([^/?]+)$/);
  return match?.[1] ?? null;
}

export function createSofiaApi(
  deps: AgentDependencies,
  config: SofiaApiConfig,
  armyApi?: { service: ArmyService; runs?: ArmyRunService; collaboration?: ArmyCollaborationService },
) {
  const agent = new SofiaAgent(deps);
  const chatApprovals = config.chatApprovals;
  if (chatApprovals) chatApprovals.registerAdapter(createApiApprovalAdapter());
  const maxBytes = integerSetting("maxBodyBytes", config.maxBodyBytes, 1_000_000, 1, 32_000_000);
  const discordRoute = config.discordInteractionRoute;
  const discordRoutePath = discordRoute?.path ?? "/v1/integrations/discord/interactions";
  const discordMaxBodyBytes = discordRoute?.maxBodyBytes ?? 1_000_000;
  if (discordRoute && (!discordRoutePath.startsWith("/") || discordRoutePath.includes("?") || discordRoutePath.includes("#"))) {
    throw new Error("Discord interaction route path must be an absolute path without query or fragment.");
  }
  if (discordRoute && (!Number.isSafeInteger(discordMaxBodyBytes) || discordMaxBodyBytes < 1 || discordMaxBodyBytes > 1_000_000)) {
    throw new Error("Discord interaction route maxBodyBytes must be between 1 and 1000000.");
  }
  const maxRunsPerKeyPerDay = integerSetting("maxRunsPerKeyPerDay", config.maxRunsPerKeyPerDay, 100, 0, 1_000_000);
  const maxToolCallsPerKeyPerDay = integerSetting("maxToolCallsPerKeyPerDay", config.maxToolCallsPerKeyPerDay, 1000, 0, 1_000_000);
  const usage = new UsageLimiter(maxRunsPerKeyPerDay, maxToolCallsPerKeyPerDay, config.usageStorePath);
  const countToolCall = (keyId: string, controller: AbortController, event: { type: string }): boolean => {
    if (event.type !== "tool.started") return true;
    try { usage.consumeToolCall(keyId); return true; }
    catch { controller.abort(new Error("API tool-call quota exceeded.")); return false; }
  };
  const cronScheduler = deps.jobRuntime ? new CronScheduler(deps.jobRuntime) : undefined;
  let cronTimer: NodeJS.Timeout | undefined;
  let cronClosed = false;
  const runs = new Map<string, ActiveRun>();
  const runStore = config.runStore;
  const persist = (run: ActiveRun): Promise<void> => {
    if (!runStore) return Promise.resolve();
    const record: RunRecord = {
      id: run.id, status: run.status,
      ...(run.result ? { result: run.result as unknown as import("../agent/types.js").AgentResult } : {}),
      ...(run.error ? { error: run.error } : {}), createdAt: run.createdAt, updatedAt: run.updatedAt,
      ownerKeyId: run.ownerKeyId, desktopCapabilities: [...run.desktopCapabilities],
      ...(run.idempotencyId ? { idempotencyId: run.idempotencyId } : {}),
      ...(run.requestFingerprint ? { requestFingerprint: run.requestFingerprint } : {}),
    };
    return runStore.save(record);
  };
  if (runStore) for (const record of runStore.loadAllSync()) {
    const interrupted = record.status === "queued" || record.status === "running";
    const validStatus = ["queued","running","completed","failed","cancelled"].includes(record.status);
    if (!validStatus || !Number.isFinite(record.createdAt) || !Number.isFinite(record.updatedAt) ||
        !Array.isArray(record.desktopCapabilities) || !record.desktopCapabilities.every((x) => typeof x === "string")) {
      void runStore.remove(record.id); continue;
    }
    const run: ActiveRun = {
      id: record.id, status: interrupted ? "failed" : record.status,
      ...(record.result ? { result: record.result as unknown as AgentRunResponse["result"] } : {}),
      ...(interrupted ? { error: "Run interrupted by server restart." } : record.error ? { error: record.error } : {}),
      controller: new AbortController(), createdAt: record.createdAt,
      updatedAt: interrupted ? Date.now() : record.updatedAt, ownerKeyId: record.ownerKeyId,
      desktopCapabilities: record.desktopCapabilities as DesktopCapability[],
      ...(record.idempotencyId ? { idempotencyId: record.idempotencyId } : {}),
      ...(record.requestFingerprint ? { requestFingerprint: record.requestFingerprint } : {}),
    };
    runs.set(run.id, run); if (interrupted) void persist(run).catch(() => undefined);
  }
  const idempotency = new Map<string, { runId: string; fingerprint: string }>();
  // Rehydrate replay protection from durable run records after a server restart.
  for (const run of runs.values()) {
    if (run.idempotencyId && run.requestFingerprint) {
      idempotency.set(run.idempotencyId, { runId: run.id, fingerprint: run.requestFingerprint });
    }
  }
  const activeByKey = new Map<string, number>();
  const requestTimeoutMs = integerSetting("requestTimeoutMs", config.requestTimeoutMs, brainTimeoutMs(), 1, 2_147_483_647);
  const maxConcurrentRunsPerKey = integerSetting("maxConcurrentRunsPerKey", config.maxConcurrentRunsPerKey, 4, 0, 256);
  const retention = integerSetting("runRetentionMs", config.runRetentionMs, 24 * 60 * 60 * 1000, 0, 365 * 24 * 60 * 60 * 1000);
  let lastPruneAt = 0;

  const publicResponse = (run: ActiveRun): AgentRunResponse => ({
    id: run.id,
    status: run.status,
    ...(run.result ? { result: run.result } : {}),
    ...(run.error ? { error: run.error } : {}),
  });

  const modelSelectionError = (input: AgentRunInput): { status: number; error: string } | undefined => {
    const requested = input.modelRouteId?.trim();
    if (!requested || requested === "auto") return undefined;
    const routes = deps.router.listRoutes?.();
    if (!routes) return { status: 503, error: "model_selection_unavailable" };
    const route = routes.find((item) => item.id === requested);
    if (!route) return { status: 400, error: "invalid_model_route" };
    if (!route.healthy) return { status: 409, error: "model_route_unavailable" };
    return undefined;
  };

  const startRun = (run: ActiveRun, input: AgentRunInput) => {
    void (async () => {
      run.status = "running";
      run.updatedAt = Date.now();
      void persist(run).catch(() => undefined);
      const timer = createPausableTimeout(requestTimeoutMs, () => run.controller.abort());
      const stopWait = chatApprovals?.onApprovalWait((event) => {
        if (event.runId !== run.brainRunId) return;
        if (event.waiting) timer.pause();
        else timer.resume();
      });
      try {
        const media = await prepareApiMedia(input);
        const result = await agent.run({
          principalId: run.ownerKeyId,
          desktopCapabilities: run.desktopCapabilities,
          task: media.task,
          ...(input.modelRouteId !== undefined ? { modelRouteId: input.modelRouteId } : {}),
          ...(input.sessionId !== undefined ? { sessionId: `${run.ownerKeyId}:${input.sessionId}` } : {}),
          ...(media.context !== undefined ? { context: media.context } : {}),
          ...(media.images?.length ? { images: media.images } : {}),
          ...(input.maxSteps ? { maxSteps: input.maxSteps } : {}),
          ...(input.acceptanceCriteria?.length ? { acceptanceCriteria: normalizeAcceptanceCriteria(input.acceptanceCriteria) } : {}),
          signal: run.controller.signal,
          onEvent: (event) => {
            countToolCall(run.ownerKeyId, run.controller, event);
            const brainRunId = typeof event.metadata?.brainRunId === "string" ? event.metadata.brainRunId : undefined;
            if (brainRunId) {
              run.brainRunId = brainRunId;
              const existing = chatApprovals?.findTargetByApiRun(run.id);
              if (existing && existing.platform !== "api") {
                chatApprovals?.attachBrainRun({ principalId: run.ownerKeyId, apiRunId: run.id }, brainRunId);
              } else {
                chatApprovals?.bindTarget({
                  platform: "api",
                  userId: run.ownerKeyId,
                  channelId: run.id,
                  principalId: run.ownerKeyId,
                  apiRunId: run.id,
                  brainRunId,
                });
              }
            }
          },
        });
        if (run.controller.signal.aborted) {
          run.status = "cancelled";
          run.error ??= "Run cancelled.";
        } else {
          run.result = result;
          run.status = "completed";
        }
      } catch (error) {
        if (run.controller.signal.aborted) {
          run.status = "cancelled";
          run.error = run.controller.signal.reason instanceof Error ? run.controller.signal.reason.message : "Run cancelled.";
        } else {
          run.status = "failed";
          run.error = error instanceof Error ? error.message : "Agent failed";
        }
      } finally {
        stopWait?.();
        timer.clear();
        run.updatedAt = Date.now();
        void persist(run).catch(() => undefined);
        const current = activeByKey.get(run.ownerKeyId) ?? 1;
        if (current <= 1) activeByKey.delete(run.ownerKeyId); else activeByKey.set(run.ownerKeyId, current - 1);
      }
    })();
  };

  const prune = () => {
    const cutoff = Date.now() - retention;
    for (const [id, run] of runs) {
      if (run.updatedAt < cutoff && !["queued", "running"].includes(run.status)) { runs.delete(id); if (runStore) void runStore.remove(id); }
    }
    for (const [key, entry] of idempotency) {
      if (!runs.has(entry.runId)) idempotency.delete(key);
    }
  };

  const server = createServer(async (req, res) => {
    const origin = req.headers.origin;
    try {
      if (discordRoute && req.url === discordRoutePath) {
        await handleDiscordInteractionHttpRequest(req, res, discordRoute.transport, discordMaxBodyBytes);
        return;
      }

      if (Date.now() - lastPruneAt > 30_000) { lastPruneAt = Date.now(); prune(); }

      if (req.method === "OPTIONS") {
        const allowed = config.allowedOrigins;
        if (origin && allowed?.length && !allowed.includes("*") && !allowed.includes(origin)) {
          res.writeHead(403, { "cache-control": "no-store", vary: "Origin" });
          return res.end();
        }
        res.writeHead(204, headers(origin, config));
        return res.end();
      }

      if (config.liveComputer && req.url?.startsWith("/live/")) {
        const handled = await config.liveComputer.handleHttp(req, res);
        if (handled) return;
      }

      if (req.method === "GET" && req.url === "/health") {
        const runtime = await currentRuntimeHealth();
        return json(res, 200, {
          ok: runtime.ok,
          service: "sofia-agent-api",
          version: "v1",
          capabilities: { mobile: true, asyncRuns: true, stream: true, scheduler: true, watchdog: true },
          scheduler: runtime.scheduler,
          gateway: runtime.gateway,
          browser: runtime.browser,
          eventLoop: runtime.eventLoop,
          jobs: runtime.jobs,
        }, origin, config);
      }

      if (!req.url?.startsWith("/v1/")) return json(res, 404, { error: "not_found" }, origin, config);

      const auth = authenticate(req, config);
      if (!auth) return json(res, 401, { error: "unauthorized" }, origin, config);

      if (chatApprovals && req.method === "GET" && req.url === "/v1/tool-approvals") {
        if (!auth.scopes.includes("agent:run") && !auth.scopes.includes("agent:read")) {
          return json(res, 403, { error: "forbidden" }, origin, config);
        }
        return json(res, 200, { approvals: chatApprovals.listPending(auth.keyId) }, origin, config);
      }
      const approvalDecisionMatch = req.url?.match(/^\/v1\/tool-approvals\/([a-f0-9]{16,32})\/decision$/i);
      if (chatApprovals && req.method === "POST" && approvalDecisionMatch) {
        if (!auth.scopes.includes("agent:run")) return json(res, 403, { error: "forbidden", requiredScope: "agent:run" }, origin, config);
        const raw = await body(req, maxBytes);
        const approve = Boolean(raw && typeof raw === "object" && (raw as { approve?: unknown }).approve === true);
        const pending = chatApprovals.listPending(auth.keyId).find((item) => item.id === approvalDecisionMatch[1]);
        if (!pending) return json(res, 404, { error: "approval_not_found" }, origin, config);
        const decided = chatApprovals.decide({
          approvalId: approvalDecisionMatch[1]!,
          decision: approve ? "approve" : "deny",
          platform: String(pending.platform ?? "api"),
          userId: String(pending.userId ?? auth.keyId),
          channelId: String(pending.channelId),
          principalId: auth.keyId,
        });
        if (!decided.accepted) return json(res, 409, { error: "approval_rejected", reason: decided.reason }, origin, config);
        return json(res, 200, { id: approvalDecisionMatch[1], decision: decided.reason }, origin, config);
      }
      const screenshotMatch = req.url?.match(/^\/v1\/(?:agent\/runs|jobs)\/([^/?]+)\/screenshot$/);
      if (req.method === "GET" && screenshotMatch) {
        const id = screenshotMatch[1]!;
        const run = runs.get(id);
        const job = deps.jobRuntime ? await deps.jobRuntime.get(id) : undefined;
        if (run && run.ownerKeyId !== auth.keyId) return json(res, 404, { error: "run_not_found" }, origin, config);
        if (job && job.ownerKeyId !== auth.keyId) return json(res, 404, { error: "run_not_found" }, origin, config);
        const brainRunId = run?.brainRunId ?? job?.snapshot?.runId;
        const shot = brainRunId ? browserScreenshotStore.peek(brainRunId, run?.ownerKeyId ?? job?.ownerKeyId) : undefined;
        if (!shot) return json(res, 404, { error: "screenshot_not_found" }, origin, config);
        res.writeHead(200, { ...headers(origin, config), "content-type": "image/png", "cache-control": "no-store" });
        res.end(shot.bytes);
        return;
      }

      const requestUrl = new URL(req.url ?? "/", "http://sofia.local");
      const isArmyRequest =
        requestUrl.pathname === "/v1/armies" ||
        requestUrl.pathname.startsWith("/v1/armies/") ||
        requestUrl.pathname === "/v1/army-runs" ||
        requestUrl.pathname.startsWith("/v1/army-runs/");
      if (isArmyRequest) {
        if (!armyApi) return json(res, 503, { error: "army_service_unavailable" }, origin, config);
        const collaborationMatch = requestUrl.pathname.match(new RegExp("^/v1/armies/([^/]+)/(messages|memory)(?:/([^/]+)/(ack))?$"));
        if (collaborationMatch) {
          if (!armyApi.collaboration) return json(res, 503, { error: "army_collaboration_unavailable" }, origin, config);
          let armyId: string;
          try { armyId = decodeURIComponent(collaborationMatch[1]!); }
          catch { return json(res, 400, { error: "invalid_army_id" }, origin, config); }
          const resource = collaborationMatch[2];
          try {
            if (resource === "messages" && collaborationMatch[4] === "ack" && req.method === "POST") {
              if (!auth.scopes.includes("army:write")) return json(res, 403, { error: "forbidden", requiredScope: "army:write" }, origin, config);
              const messageId = decodeURIComponent(collaborationMatch[3]!);
              const rawValue = await body(req, maxBytes);
              if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) return json(res, 400, { error: "invalid_acknowledgement" }, origin, config);
              const raw = rawValue as Record<string, unknown>;
              if (typeof raw.agentId !== "string") return json(res, 400, { error: "agent_id_required" }, origin, config);
              const message = await armyApi.collaboration.acknowledge(auth.keyId, armyId, messageId, raw.agentId);
              return message ? json(res, 200, { message }, origin, config) : json(res, 404, { error: "message_not_found" }, origin, config);
            }
            if (resource === "messages" && req.method === "GET") {
              if (!auth.scopes.includes("army:read")) return json(res, 403, { error: "forbidden", requiredScope: "army:read" }, origin, config);
              const agentId = requestUrl.searchParams.get("agentId") ?? undefined;
              return json(res, 200, { messages: await armyApi.collaboration.listMessages(auth.keyId, armyId, agentId) }, origin, config);
            }
            if (resource === "messages" && req.method === "POST") {
              if (!auth.scopes.includes("army:write")) return json(res, 403, { error: "forbidden", requiredScope: "army:write" }, origin, config);
              const rawValue = await body(req, maxBytes);
              if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) return json(res, 400, { error: "invalid_army_message" }, origin, config);
              const raw = rawValue as Record<string, unknown>;
              if (typeof raw.senderAgentId !== "string" || typeof raw.body !== "string" ||
                  (raw.recipientAgentId !== undefined && typeof raw.recipientAgentId !== "string")) {
                return json(res, 400, { error: "invalid_army_message" }, origin, config);
              }
              const message = await armyApi.collaboration.sendMessage(auth.keyId, armyId, raw.senderAgentId,
                raw.recipientAgentId as string | undefined, raw.body);
              return json(res, 201, { message }, origin, config);
            }
            if (resource === "memory" && req.method === "GET") {
              if (!auth.scopes.includes("army:read")) return json(res, 403, { error: "forbidden", requiredScope: "army:read" }, origin, config);
              return json(res, 200, { memory: await armyApi.collaboration.getMemory(auth.keyId, armyId) }, origin, config);
            }
            if (resource === "memory" && req.method === "PUT") {
              if (!auth.scopes.includes("army:write")) return json(res, 403, { error: "forbidden", requiredScope: "army:write" }, origin, config);
              const rawValue = await body(req, maxBytes);
              if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) return json(res, 400, { error: "invalid_army_memory" }, origin, config);
              const raw = rawValue as Record<string, unknown>;
              if (typeof raw.key !== "string" || typeof raw.value !== "string" || typeof raw.authorAgentId !== "string") {
                return json(res, 400, { error: "invalid_army_memory" }, origin, config);
              }
              const entry = await armyApi.collaboration.putMemory(auth.keyId, armyId, raw.key, raw.value, raw.authorAgentId);
              return json(res, 200, { entry }, origin, config);
            }
            return json(res, 405, { error: "method_not_allowed" }, origin, config);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Army collaboration request failed.";
            const status = message === "Army not found." ? 404 : 400;
            return json(res, status, { error: status === 404 ? "army_not_found" : "invalid_army_collaboration_request", message }, origin, config);
          }
        }
        const runMatch = requestUrl.pathname.match(/^\/v1\/army-runs\/([^/]+)$/);
        if (requestUrl.pathname === "/v1/army-runs") {
          if (req.method !== "GET") return json(res, 405, { error: "method_not_allowed" }, origin, config);
          if (!auth.scopes.includes("army:read")) return json(res, 403, { error: "forbidden", requiredScope: "army:read" }, origin, config);
          if (!armyApi.runs) return json(res, 503, { error: "army_execution_unavailable" }, origin, config);
          return json(res, 200, { runs: await armyApi.runs.list(auth.keyId) }, origin, config);
        }
        if (runMatch) {
          if (!armyApi.runs) return json(res, 503, { error: "army_execution_unavailable" }, origin, config);
          let runId: string;
          try { runId = decodeURIComponent(runMatch[1]!); }
          catch { return json(res, 400, { error: "invalid_army_run_id" }, origin, config); }
          if (req.method === "GET") {
            if (!auth.scopes.includes("army:read")) return json(res, 403, { error: "forbidden", requiredScope: "army:read" }, origin, config);
            const run = await armyApi.runs.get(auth.keyId, runId);
            return run
              ? json(res, 200, { run }, origin, config)
              : json(res, 404, { error: "army_run_not_found" }, origin, config);
          }
          if (req.method === "DELETE") {
            if (!auth.scopes.includes("army:execute")) return json(res, 403, { error: "forbidden", requiredScope: "army:execute" }, origin, config);
            const cancelled = await armyApi.runs.cancel(auth.keyId, runId);
            return cancelled
              ? json(res, 202, { id: runId, status: "cancelled" }, origin, config)
              : json(res, 409, { error: "army_run_not_running" }, origin, config);
          }
          return json(res, 405, { error: "method_not_allowed" }, origin, config);
        }

        const executeMatch = requestUrl.pathname.match(/^\/v1\/armies\/([^/]+)\/execute$/);
        if (executeMatch && req.method === "POST") {
          if (!auth.scopes.includes("army:execute")) return json(res, 403, { error: "forbidden", requiredScope: "army:execute" }, origin, config);
          if (!armyApi.runs) return json(res, 503, { error: "army_execution_unavailable" }, origin, config);
          let armyId: string;
          try { armyId = decodeURIComponent(executeMatch[1]!); }
          catch { return json(res, 400, { error: "invalid_army_id" }, origin, config); }
          const raw = await body(req, maxBytes);
          if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof (raw as Record<string, unknown>).task !== "string") {
            return json(res, 400, { error: "task_required" }, origin, config);
          }
          const task = (raw as Record<string, unknown>).task as string;
          if (!task.trim() || task.length > 20_000) return json(res, 400, { error: "invalid_task" }, origin, config);
          if (!(await armyApi.service.get(auth.keyId, armyId))) {
            return json(res, 404, { error: "army_not_found" }, origin, config);
          }
          try { usage.consume(auth.keyId); }
          catch { return json(res, 429, { error: "quota_exceeded" }, origin, config); }
          try {
            const run = await armyApi.runs.start(auth.keyId, armyId, task);
            return json(res, 202, { run }, origin, config);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Army execution failed.";
            const status = message === "Army not found." ? 404
              : message.includes("execution limit") || message.includes("must be a non-empty") ? 400 : 502;
            return json(res, status, {
              error: status === 404 ? "army_not_found" : status === 400 ? "invalid_army_execution" : "army_execution_failed",
              message,
            }, origin, config);
          }
        }

        const itemMatch = requestUrl.pathname.match(/^\/v1\/armies\/([^/]+)$/);
        if (requestUrl.pathname !== "/v1/armies" && !itemMatch) {
          return json(res, 404, { error: "army_not_found" }, origin, config);
        }
        if (req.method === "GET") {
          if (!auth.scopes.includes("army:read")) return json(res, 403, { error: "forbidden", requiredScope: "army:read" }, origin, config);
          if (!itemMatch) return json(res, 200, { armies: await armyApi.service.list(auth.keyId) }, origin, config);
          let armyId: string;
          try { armyId = decodeURIComponent(itemMatch[1]!); }
          catch { return json(res, 400, { error: "invalid_army_id" }, origin, config); }
          const army = await armyApi.service.get(auth.keyId, armyId);
          return army
            ? json(res, 200, { army }, origin, config)
            : json(res, 404, { error: "army_not_found" }, origin, config);
        }
        if (req.method === "POST" && !itemMatch) {
          if (!auth.scopes.includes("army:write")) return json(res, 403, { error: "forbidden", requiredScope: "army:write" }, origin, config);
          const raw = await body(req, maxBytes);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json(res, 400, { error: "invalid_army" }, origin, config);
          try {
            return json(res, 201, { army: await armyApi.service.create(auth.keyId, raw as ArmyCreateInput) }, origin, config);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Army creation failed.";
            const status = error instanceof ArmyConflictError || message.includes("already exists") ? 409
              : error instanceof ArmyValidationError ? 400 : 500;
            return json(res, status, {
              error: status === 409 ? "army_conflict" : status === 400 ? "invalid_army" : "army_storage_failed",
              message,
            }, origin, config);
          }
        }
        if (itemMatch && (req.method === "PATCH" || req.method === "DELETE")) {
          if (!auth.scopes.includes("army:write")) return json(res, 403, { error: "forbidden", requiredScope: "army:write" }, origin, config);
          let armyId: string;
          try { armyId = decodeURIComponent(itemMatch[1]!); }
          catch { return json(res, 400, { error: "invalid_army_id" }, origin, config); }
          const raw = await body(req, maxBytes);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json(res, 400, { error: "invalid_army_request" }, origin, config);
          const input = raw as Record<string, unknown>;
          if (!Number.isSafeInteger(input.expectedVersion) || (input.expectedVersion as number) < 1) {
            return json(res, 400, { error: "expected_version_required" }, origin, config);
          }
          try {
            if (req.method === "PATCH") {
              return json(res, 200, {
                army: await armyApi.service.update(auth.keyId, armyId, input as unknown as ArmyUpdateInput),
              }, origin, config);
            }
            await armyApi.service.archive(auth.keyId, armyId, input.expectedVersion as number);
            return json(res, 200, { id: armyId, status: "archived" }, origin, config);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Army operation failed.";
            const status = error instanceof ArmyConflictError ? 409
              : error instanceof ArmyValidationError ? (message === "Army not found." ? 404 : 400) : 500;
            return json(res, status, {
              error: status === 409 ? "army_conflict" : status === 404 ? "army_not_found" : status === 400 ? "invalid_army" : "army_storage_failed",
              message,
            }, origin, config);
          }
        }
        return json(res, 405, { error: "method_not_allowed" }, origin, config);
      }
      const isMemoryRequest = requestUrl.pathname === "/v1/memory" || requestUrl.pathname.startsWith("/v1/memory/");
      if (isMemoryRequest) {
        if (!deps.userMemoryStore) return json(res, 503, { error: "user_memory_unavailable" }, origin, config);
        if (req.method === "GET") {
          if (!auth.scopes.includes("memory:read")) return json(res, 403, { error: "forbidden", requiredScope: "memory:read" }, origin, config);
          const query = requestUrl.searchParams.get("q")?.trim() ?? "";
          if (query.length > 1000) return json(res, 400, { error: "memory_query_too_long" }, origin, config);
          const rawLimit = Number(requestUrl.searchParams.get("limit") ?? "8");
          const limit = Number.isSafeInteger(rawLimit) ? Math.max(1, Math.min(20, rawLimit)) : 8;
          const memories = query
            ? await deps.userMemoryStore.find(auth.keyId, query, limit)
            : (await deps.userMemoryStore.list(auth.keyId)).slice(0, 200);
          return json(res, 200, { memories }, origin, config);
        }
        if (req.method === "POST" && requestUrl.pathname === "/v1/memory") {
          if (!auth.scopes.includes("memory:write")) return json(res, 403, { error: "forbidden", requiredScope: "memory:write" }, origin, config);
          const raw = await body(req, maxBytes);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json(res, 400, { error: "invalid_memory_entry" }, origin, config);
          const input = raw as Record<string, unknown>;
          const kinds = ["preference", "fact", "goal", "instruction"];
          if (typeof input.kind !== "string" || !kinds.includes(input.kind) ||
              typeof input.content !== "string" || input.content.trim().length < 3 || input.content.length > 1200) {
            return json(res, 400, { error: "invalid_memory_entry" }, origin, config);
          }
          try {
            const entry = createUserMemoryEntry(input.kind as UserMemoryKind, input.content);
            await deps.userMemoryStore.save(auth.keyId, entry);
            const saved = (await deps.userMemoryStore.list(auth.keyId)).find((item) => item.id === entry.id);
            if (!saved) return json(res, 500, { error: "memory_write_failed" }, origin, config);
            return json(res, 201, { memory: saved }, origin, config);
          } catch {
            return json(res, 400, { error: "memory_entry_rejected" }, origin, config);
          }
        }
        if (req.method === "DELETE" && requestUrl.pathname === "/v1/memory") {
          if (!auth.scopes.includes("memory:write")) return json(res, 403, { error: "forbidden", requiredScope: "memory:write" }, origin, config);
          await deps.userMemoryStore.clear(auth.keyId);
          return json(res, 200, { cleared: true }, origin, config);
        }
        const memoryIdMatch = requestUrl.pathname.match(/^\/v1\/memory\/([^/]+)$/);
        if (req.method === "DELETE" && memoryIdMatch) {
          if (!auth.scopes.includes("memory:write")) return json(res, 403, { error: "forbidden", requiredScope: "memory:write" }, origin, config);
          let memoryId: string;
          try { memoryId = decodeURIComponent(memoryIdMatch[1]!); } catch { return json(res, 400, { error: "invalid_memory_id" }, origin, config); }
          if (!memoryId || memoryId.length > 256) return json(res, 400, { error: "invalid_memory_id" }, origin, config);
          const deleted = await deps.userMemoryStore.delete(auth.keyId, memoryId);
          return deleted ? json(res, 200, { deleted: true }, origin, config) : json(res, 404, { error: "memory_not_found" }, origin, config);
        }
        return json(res, 405, { error: "method_not_allowed" }, origin, config);
      }

      const isCronRequest = requestUrl.pathname.startsWith("/v1/cron/");
      if (isCronRequest && !deps.jobRuntime) return json(res, 503, { error: "cron_scheduler_unavailable" }, origin, config);
      if (isCronRequest && req.method === "GET" && !auth.scopes.some(scope => scope === "cron:read" || scope === "cron:manage")) {
        return json(res, 403, { error: "forbidden", requiredScope: "cron:read" }, origin, config);
      }
      if (isCronRequest && req.method !== "GET" && !auth.scopes.includes("cron:manage")) {
        return json(res, 403, { error: "forbidden", requiredScope: "cron:manage" }, origin, config);
      }

      // Authorization scopes are enforced at the API boundary, not merely used to
      // derive desktop capabilities. Admin scopes do not implicitly grant run access.
      const isRunRequest = req.method === "POST" && (req.url === "/v1/agent/runs" || req.url === "/v1/agent/runs/stream" || req.url === "/v1/jobs");
      if (isRunRequest && !auth.scopes.includes("agent:run")) {
        return json(res, 403, { error: "forbidden", requiredScope: "agent:run" }, origin, config);
      }
      const isJobReadRequest = req.method === "GET" && (req.url === "/v1/jobs" || (req.url?.startsWith("/v1/jobs/") === true && !req.url.endsWith("/resume") && !req.url.endsWith("/cancel")));
      if (isJobReadRequest && !auth.scopes.some((scope) => scope === "agent:read" || scope === "agent:run")) {
        return json(res, 403, { error: "forbidden", requiredScope: "agent:read" }, origin, config);
      }
      const isRunRead = req.method === "GET" && pathId(req.url ?? "") !== null;
      if (isRunRead && !auth.scopes.some((scope) => scope === "agent:read" || scope === "agent:run")) {
        return json(res, 403, { error: "forbidden", requiredScope: "agent:read" }, origin, config);
      }
      const isRunCancellation = req.method === "DELETE" && pathId(req.url ?? "") !== null;
      if (isRunCancellation && !auth.scopes.includes("agent:run")) {
        return json(res, 403, { error: "forbidden", requiredScope: "agent:run" }, origin, config);
      }
      const isJobMutation = req.method === "POST" && req.url?.startsWith("/v1/jobs/") === true && (req.url.endsWith("/resume") || req.url.endsWith("/cancel"));
      if (isJobMutation && !auth.scopes.includes("agent:run")) {
        return json(res, 403, { error: "forbidden", requiredScope: "agent:run" }, origin, config);
      }

      const adminScope = config.securityAdminScope ?? "security:admin";
      const isSecurityAdmin = auth.scopes.includes(adminScope);
      if (req.method === "GET" && req.url === "/v1/models") {
        const routes = deps.router.listRoutes?.();
        if (!routes) return json(res, 503, { error: "model_selection_unavailable" }, origin, config);
        return json(res, 200, {
          automaticSelection: true,
          models: routes.map((route) => ({
            id: route.id,
            model: route.model ?? route.id,
            capabilities: [...route.capabilities],
            healthy: route.healthy,
          })),
        }, origin, config);
      }
      if (req.method === "GET" && req.url === "/v1/learning/diagnostics") {
        if (!isSecurityAdmin) return json(res, 403, { error: "forbidden" }, origin, config);
        if (!deps.learningDiagnostics) return json(res, 503, { error: "learning_diagnostics_unavailable" }, origin, config);
        return json(res, 200, deps.learningDiagnostics(), origin, config);
      }
      if (req.method === "GET" && req.url === "/v1/security/status") {
        if (!isSecurityAdmin) return json(res, 403, { error: "forbidden" }, origin, config);
        return json(res, 200, {
          ...deps.securityController?.status?.(),
          auditEvents: deps.securityAudit && "list" in deps.securityAudit ? (deps.securityAudit as { list: () => unknown[] }).list().length : 0,
        }, origin, config);
      }
      if (req.method === "POST" && req.url === "/v1/security/kill") {
        if (!isSecurityAdmin) return json(res, 403, { error: "forbidden" }, origin, config);
        const input = (await body(req, maxBytes)) as { reason?: unknown };
        deps.securityController?.kill(typeof input.reason === "string" && input.reason.trim() ? input.reason.trim() : "Security administrator activated kill switch.");
        return json(res, 202, { ok: true, status: deps.securityController?.status?.() }, origin, config);
      }
      if (req.method === "POST" && req.url === "/v1/security/revive") {
        if (!isSecurityAdmin) return json(res, 403, { error: "forbidden" }, origin, config);
        deps.securityController?.revive();
        return json(res, 200, { ok: true, status: deps.securityController?.status?.() }, origin, config);
      }
      if (req.method === "GET" && req.url === "/v1/security/audit") {
        if (!isSecurityAdmin) return json(res, 403, { error: "forbidden" }, origin, config);
        const events = deps.securityAudit && "list" in deps.securityAudit ? (deps.securityAudit as { list: () => unknown[] }).list() : [];
        return json(res, 200, { events }, origin, config);
      }

      const id = pathId(req.url);
      if (id && req.method === "GET") {
        let run = runs.get(id);
        // During a rolling restart, the request may reach a new API process
        // whose in-memory map has not seen a run accepted by the previous one.
        // Rehydrate from the shared persistent store, and refresh newer records
        // so status polling follows updates written by the original process.
        const stored = runStore?.load?.(id);
        if (stored && (!run || stored.updatedAt > run.updatedAt)) {
          run = {
            id: stored.id,
            status: stored.status,
            ...(stored.result ? { result: stored.result as unknown as AgentRunResponse["result"] } : {}),
            ...(stored.error ? { error: stored.error } : {}),
            controller: new AbortController(),
            createdAt: stored.createdAt,
            updatedAt: stored.updatedAt,
            ownerKeyId: stored.ownerKeyId,
            desktopCapabilities: stored.desktopCapabilities as DesktopCapability[],
            ...(stored.idempotencyId ? { idempotencyId: stored.idempotencyId } : {}),
            ...(stored.requestFingerprint ? { requestFingerprint: stored.requestFingerprint } : {}),
          };
          runs.set(id, run);
        }
        if (!run || run.ownerKeyId !== auth.keyId) return json(res, 404, { error: "run_not_found" }, origin, config);
        return json(res, 200, publicResponse(run), origin, config);
      }

      if (id && req.method === "DELETE") {
        const run = runs.get(id);
        if (!run || run.ownerKeyId !== auth.keyId) return json(res, 404, { error: "run_not_found" }, origin, config);
        if (run.status === "queued" || run.status === "running") {
          run.controller.abort();
          run.status = "cancelled";
          run.updatedAt = Date.now();
          void persist(run).catch(() => undefined);
        }
        return json(res, 200, publicResponse(run), origin, config);
      }

      if (req.method === "POST" && req.url === "/v1/agent/runs/stream") {
        const parsed = validateAgentRunInput(await body(req, maxBytes));
        if (!parsed.valid) return json(res, 400, { error: parsed.error }, origin, config);
        const input = parsed.input;
        const selectionError = modelSelectionError(input);
        if (selectionError) return json(res, selectionError.status, { error: selectionError.error }, origin, config);
        if (!input.task?.trim()) return json(res, 400, { error: "task_required" }, origin, config);
        try { usage.consume(auth.keyId); } catch {
          return json(res, 429, { error: "quota_exceeded" }, origin, config);
        }
        const runId = randomUUID();
        const controller = new AbortController();
        const timer = createPausableTimeout(requestTimeoutMs, () => controller.abort());
        const run: ActiveRun = { id: runId, status: "queued", controller, createdAt: Date.now(), updatedAt: Date.now(), ownerKeyId: auth.keyId, desktopCapabilities: desktopCapabilitiesFromScopes(auth.scopes) };
        runs.set(runId, run);
        const stopWait = chatApprovals?.onApprovalWait((event) => {
          if (event.runId !== run.brainRunId) return;
          if (event.waiting) timer.pause();
          else timer.resume();
        });
        void persist(run).catch(() => undefined);
        res.writeHead(200, {
          ...headers(origin, config),
          "content-type": "text/event-stream; charset=utf-8",
          connection: "keep-alive",
        });
        const send = (event: unknown) => {
          if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
        };
        const abortOnDisconnect = () => {
          if (!res.writableEnded) controller.abort(new Error("SSE client disconnected."));
        };
        res.on("close", abortOnDisconnect);
        try {
          run.status = "running";
          const media = await prepareApiMedia(input);
          const result = await agent.run({
            principalId: auth.keyId,
            desktopCapabilities: desktopCapabilitiesFromScopes(auth.scopes),
            task: media.task,
            ...(input.modelRouteId !== undefined ? { modelRouteId: input.modelRouteId } : {}),
            ...(input.sessionId !== undefined ? { sessionId: `${auth.keyId}:${input.sessionId}` } : {}),
            ...(media.context !== undefined ? { context: media.context } : {}),
            ...(media.images?.length ? { images: media.images } : {}),
            ...(input.maxSteps ? { maxSteps: input.maxSteps } : {}),
            ...(input.acceptanceCriteria?.length ? { acceptanceCriteria: normalizeAcceptanceCriteria(input.acceptanceCriteria) } : {}),
            signal: controller.signal,
            onEvent: (event) => {
              if (!countToolCall(auth.keyId, controller, event)) return;
              const brainRunId = typeof event.metadata?.brainRunId === "string" ? event.metadata.brainRunId : undefined;
              if (brainRunId) {
                run.brainRunId = brainRunId;
                chatApprovals?.bindTarget({
                  platform: "api",
                  userId: auth.keyId,
                  channelId: run.id,
                  principalId: auth.keyId,
                  apiRunId: run.id,
                  brainRunId,
                });
              }
              send({ type: "event", runId, event });
            },
          });
          if (controller.signal.aborted) throw new Error("Run cancelled.");
          run.result = result;
          run.status = "completed";
          send({ type: "result", runId, status: "completed", result: run.result });
        } catch (error) {
          run.status = controller.signal.aborted ? "cancelled" : "failed";
          run.error = controller.signal.aborted
            ? controller.signal.reason instanceof Error ? controller.signal.reason.message : "Run cancelled."
            : error instanceof Error ? error.message : "Agent failed";
          send({ type: "error", runId, status: run.status, error: run.error });
        }
        send({ type: "done", runId });
        run.updatedAt = Date.now();
        void persist(run).catch(() => undefined);
        stopWait?.();
        timer.clear();
        res.off("close", abortOnDisconnect);
        if (!res.destroyed) return res.end();
        return;
      }

      if (req.method === "POST" && req.url === "/v1/agent/runs") {
        const parsed = validateAgentRunInput(await body(req, maxBytes));
        if (!parsed.valid) return json(res, 400, { error: parsed.error }, origin, config);
        const input = parsed.input;
        const selectionError = modelSelectionError(input);
        if (selectionError) return json(res, selectionError.status, { error: selectionError.error }, origin, config);
        if (!input.task?.trim()) return json(res, 400, { error: "task_required" }, origin, config);
        const assistantSchedulerForRun = getAssistantScheduler();
        if (assistantSchedulerForRun) {
          const scheduled = await handleAssistantChat({
            text: input.task,
            destination: { platform: "api", channelId: auth.keyId, ownerKeyId: auth.keyId },
            scheduler: assistantSchedulerForRun,
          });
          if (scheduled) return json(res, 202, { status: "scheduled", message: scheduled }, origin, config);
        }

        // Async mode is the reliable path for phones: the browser may sleep,
        // change networks, or be backgrounded while Sofia continues server-side.
        if (input.async) {
          const header = req.headers["idempotency-key"];
          const rawIdempotencyKey = Array.isArray(header) ? header[0] : header;
          const idempotencyKey = rawIdempotencyKey?.trim();
          if (idempotencyKey && (idempotencyKey.length > 128 || /[\x00-\x1f\x7f]/.test(idempotencyKey))) {
            return json(res, 400, { error: "invalid_idempotency_key" }, origin, config);
          }
          // Hash the owner-scoped key so raw idempotency tokens never reach disk.
          const idempotencyId = idempotencyKey
            ? createHash("sha256").update(auth.keyId).update(":").update(idempotencyKey).digest("hex")
            : undefined;
          const requestFingerprint = idempotencyFingerprint({
            task: input.task,
            ...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
            ...(input.context !== undefined ? { context: input.context } : {}),
            ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
            ...(input.modelRouteId !== undefined ? { modelRouteId: input.modelRouteId } : {}),
            ...(input.acceptanceCriteria !== undefined ? { acceptanceCriteria: input.acceptanceCriteria } : {}),
            ...(input.priority !== undefined ? { priority: input.priority } : {}),
            ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
            ...(input.images !== undefined ? { images: input.images } : {}),
          });
          if (idempotencyId) {
            const existing = idempotency.get(idempotencyId);
            const existingRun = existing ? runs.get(existing.runId) : undefined;
            if (existing && existingRun && existing.fingerprint !== requestFingerprint) {
              return json(res, 409, { error: "idempotency_key_reused", message: "This idempotency key was already used with a different request." }, origin, config);
            }
            if (existingRun) return json(res, 200, publicResponse(existingRun), origin, config);
            if (existing) idempotency.delete(idempotencyId);
          }
          const active = activeByKey.get(auth.keyId) ?? 0;
          if (active >= maxConcurrentRunsPerKey) {
            res.setHeader("retry-after", "2");
            return json(res, 429, { error: "concurrency_limit", retryAfterMs: 2000 }, origin, config);
          }
          try { usage.consume(auth.keyId); } catch (error) {
            return json(res, 429, { error: "quota_exceeded", message: error instanceof Error ? error.message : "Quota exceeded" }, origin, config);
          }
          const runId = randomUUID();
          const run: ActiveRun = {
            id: runId,
            status: "queued",
            controller: new AbortController(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
            ownerKeyId: auth.keyId,
            desktopCapabilities: desktopCapabilitiesFromScopes(auth.scopes),
            ...(idempotencyId ? { idempotencyId, requestFingerprint } : {}),
          };
          runs.set(runId, run);
          try {
            // A 202 response is an acceptance promise: persist the queued record
            // before acknowledging so a following status poll cannot race the disk write.
            await persist(run);
          } catch {
            runs.delete(runId);
            return json(res, 503, { error: "run_persistence_unavailable" }, origin, config);
          }
          if (idempotencyId) idempotency.set(idempotencyId, { runId, fingerprint: requestFingerprint });
          activeByKey.set(auth.keyId, active + 1);
          startRun(run, {
            ...input,
            ...(input.context !== undefined
              ? { context: typeof input.context === "string" ? input.context : JSON.stringify(input.context) }
              : {}),
            ...(input.acceptanceCriteria?.length ? { acceptanceCriteria: normalizeAcceptanceCriteria(input.acceptanceCriteria) } : {}),
          });
          return json(res, 202, publicResponse(run), origin, config);
        }

        try { usage.consume(auth.keyId); } catch (error) {
          return json(res, 429, { error: "quota_exceeded", message: error instanceof Error ? error.message : "Quota exceeded" }, origin, config);
        }

        const controller = new AbortController();
        const timer = createPausableTimeout(requestTimeoutMs, () => controller.abort());
        const runId = randomUUID();
        let brainRunId: string | undefined;
        const stopWait = chatApprovals?.onApprovalWait((event) => {
          if (event.runId !== brainRunId) return;
          if (event.waiting) timer.pause();
          else timer.resume();
        });
        try {
          const media = await prepareApiMedia(input);
          const result = await agent.run({
            principalId: auth.keyId,
            desktopCapabilities: desktopCapabilitiesFromScopes(auth.scopes),
            task: media.task,
            ...(input.modelRouteId !== undefined ? { modelRouteId: input.modelRouteId } : {}),
            ...(input.sessionId !== undefined ? { sessionId: `${auth.keyId}:${input.sessionId}` } : {}),
            ...(media.context !== undefined ? { context: media.context } : {}),
            ...(media.images?.length ? { images: media.images } : {}),
            ...(input.maxSteps ? { maxSteps: input.maxSteps } : {}),
            ...(input.acceptanceCriteria?.length ? { acceptanceCriteria: normalizeAcceptanceCriteria(input.acceptanceCriteria) } : {}),
            signal: controller.signal,
            onEvent: (event) => {
              countToolCall(auth.keyId, controller, event);
              const nextBrainRunId = typeof event.metadata?.brainRunId === "string" ? event.metadata.brainRunId : undefined;
              if (nextBrainRunId) {
                brainRunId = nextBrainRunId;
                chatApprovals?.bindTarget({
                  platform: "api",
                  userId: auth.keyId,
                  channelId: runId,
                  principalId: auth.keyId,
                  apiRunId: runId,
                  brainRunId,
                });
              }
            },
          });
          if (controller.signal.aborted) {
            const reason = controller.signal.reason instanceof Error ? controller.signal.reason.message : "Request timed out or was cancelled.";
            return json(res, reason === "API tool-call quota exceeded." ? 429 : 504, { id: runId, status: "failed", error: reason }, origin, config);
          }
          return json(res, 200, { id: runId, status: "completed", result }, origin, config);
        } catch (error) {
          return json(res, 502, {
            id: runId,
            status: "failed",
            error: controller.signal.aborted ? "Request timed out or was cancelled." : error instanceof Error ? error.message : "Agent failed",
          }, origin, config);
        } finally {
          stopWait?.();
          timer.clear();
        }
      }

      if (isCronRequest && cronScheduler) {
        const schedulePath = "/v1/cron/schedules";
        const historyMatch = requestUrl.pathname.match(/^\/v1\/cron\/schedules\/([^/]+)\/history$/);
        const actionMatch = requestUrl.pathname.match(/^\/v1\/cron\/schedules\/([^/]+)\/(enable|disable)$/);
        if (req.method === "GET" && requestUrl.pathname === schedulePath) {
          return json(res, 200, { schedules: await cronScheduler.list(auth.keyId) }, origin, config);
        }
        if (req.method === "POST" && requestUrl.pathname === schedulePath) {
          const raw = await body(req, maxBytes);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json(res, 400, { error: "invalid_cron_schedule" }, origin, config);
          const input = raw as Record<string, unknown>;
          if (typeof input.name !== "string" || input.name.length > 200 ||
              typeof input.task !== "string" || input.task.length > 20_000 ||
              typeof input.timeZone !== "string" || input.timeZone.length > 100) {
            return json(res, 400, { error: "invalid_cron_schedule", message: "name, task and timeZone are required and must be within limits" }, origin, config);
          }
          if (input.cron !== undefined && typeof input.cron !== "string") return json(res, 400, { error: "invalid_cron_schedule", message: "cron must be a string" }, origin, config);
          if (input.runAt !== undefined && typeof input.runAt !== "string") return json(res, 400, { error: "invalid_cron_schedule", message: "runAt must be a string" }, origin, config);
          if (input.misfirePolicy !== undefined && input.misfirePolicy !== "skip" && input.misfirePolicy !== "run-once") {
            return json(res, 400, { error: "invalid_cron_schedule", message: "misfirePolicy must be skip or run-once" }, origin, config);
          }
          if (input.maxRetries !== undefined && (!Number.isInteger(input.maxRetries) || Number(input.maxRetries) < 0 || Number(input.maxRetries) > 10)) {
            return json(res, 400, { error: "invalid_cron_schedule", message: "maxRetries must be an integer from 0 to 10" }, origin, config);
          }
          if (input.timeoutMs !== undefined && (!Number.isInteger(input.timeoutMs) || Number(input.timeoutMs) < 1_000 || Number(input.timeoutMs) > 86_400_000)) {
            return json(res, 400, { error: "invalid_cron_schedule", message: "timeoutMs must be an integer from 1000 to 86400000" }, origin, config);
          }
          if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
            return json(res, 400, { error: "invalid_cron_schedule", message: "enabled must be a boolean" }, origin, config);
          }
          const scheduleInput: CronScheduleInput = {
            name: input.name, task: input.task, timeZone: input.timeZone, ownerKeyId: auth.keyId,
            ...(typeof input.cron === "string" ? { cron: input.cron } : {}),
            ...(typeof input.runAt === "string" ? { runAt: input.runAt } : {}),
            ...(typeof input.enabled === "boolean" ? { enabled: input.enabled } : {}),
            ...(input.misfirePolicy === "skip" || input.misfirePolicy === "run-once" ? { misfirePolicy: input.misfirePolicy } : {}),
            ...(typeof input.maxRetries === "number" ? { maxRetries: input.maxRetries } : {}),
            ...(typeof input.timeoutMs === "number" ? { timeoutMs: input.timeoutMs } : {}),
          };
          try {
            const created = await cronScheduler.create(scheduleInput, auth.keyId);
            return json(res, 201, created, origin, config);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Invalid cron schedule";
            return json(res, message.startsWith("Schedule quota exceeded") ? 429 : 400, { error: message.startsWith("Schedule quota exceeded") ? "quota_exceeded" : "invalid_cron_schedule", message }, origin, config);
          }
        }
        if (historyMatch && req.method === "GET") {
          try {
            return json(res, 200, { history: await cronScheduler.history(historyMatch[1]!, auth.keyId) }, origin, config);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Cron history unavailable";
            const status = message === "Unknown cron schedule" ? 404 : message.startsWith("Not authorized") ? 403 : 400;
            return json(res, status, { error: "cron_history_unavailable", message }, origin, config);
          }
        }
        if (actionMatch && req.method === "POST") {
          try {
            const updated = await cronScheduler.setEnabled(actionMatch[1]!, actionMatch[2] === "enable", auth.keyId);
            return json(res, 200, updated, origin, config);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Cron schedule update failed";
            const status = message === "Unknown cron schedule" ? 404 : message.startsWith("Not authorized") ? 403 : 400;
            return json(res, status, { error: "cron_schedule_update_failed", message }, origin, config);
          }
        }
        const cancelMatch = requestUrl.pathname.match(/^\/v1\/cron\/schedules\/([^/]+)$/);
        if (cancelMatch && req.method === "DELETE") {
          try {
            const cancelled = await cronScheduler.cancel(cancelMatch[1]!, auth.keyId);
            return cancelled
              ? json(res, 200, { id: cancelMatch[1], status: "disabled" }, origin, config)
              : json(res, 404, { error: "cron_schedule_not_found" }, origin, config);
          } catch (error) {
            const message = error instanceof Error ? error.message : "Cron schedule cancellation failed";
            const status = message.startsWith("Not authorized") ? 403 : 400;
            return json(res, status, { error: "cron_schedule_cancel_failed", message }, origin, config);
          }
        }
        return json(res, 404, { error: "not_found" }, origin, config);
      }


      const assistantScheduler = getAssistantScheduler();
      if (assistantScheduler && (req.url === "/v1/schedules" || req.url?.startsWith("/v1/schedules/"))) {
        if (!auth.scopes.includes("agent:run") && !auth.scopes.includes("agent:read") && !auth.scopes.includes("cron:read") && !auth.scopes.includes("cron:manage")) {
          return json(res, 403, { error: "forbidden" }, origin, config);
        }
        if (req.method === "GET" && req.url === "/v1/schedules") {
          return json(res, 200, await assistantScheduler.list(auth.keyId), origin, config);
        }
        if (req.method === "POST" && req.url === "/v1/schedules") {
          if (!auth.scopes.includes("agent:run") && !auth.scopes.includes("cron:manage")) {
            return json(res, 403, { error: "forbidden", requiredScope: "agent:run" }, origin, config);
          }
          const raw = await body(req, maxBytes);
          const text = raw && typeof raw === "object" && typeof (raw as { text?: unknown }).text === "string"
            ? (raw as { text: string }).text
            : "";
          const reply = await handleAssistantChat({
            text,
            destination: { platform: "api", channelId: auth.keyId, ownerKeyId: auth.keyId },
            scheduler: assistantScheduler,
          });
          return reply
            ? json(res, 201, { message: reply, ...(await assistantScheduler.list(auth.keyId)) }, origin, config)
            : json(res, 400, { error: "unrecognized_schedule", message: "Send a Thai or English schedule or monitor request in text." }, origin, config);
        }
        const scheduleAction = req.url?.match(/^\/v1\/schedules\/([^/]+)(?:\/(pause|unpause))?$/);
        if (scheduleAction?.[1] && req.method === "POST" && scheduleAction[2]) {
          const updated = await assistantScheduler.setStatus(scheduleAction[1], auth.keyId, scheduleAction[2] === "pause" ? "paused" : "enabled");
          return updated ? json(res, 200, updated, origin, config) : json(res, 404, { error: "schedule_not_found" }, origin, config);
        }
        if (scheduleAction?.[1] && req.method === "DELETE" && !scheduleAction[2]) {
          const removed = await assistantScheduler.remove(scheduleAction[1], auth.keyId);
          return removed ? json(res, 200, { id: scheduleAction[1], status: "disabled" }, origin, config) : json(res, 404, { error: "schedule_not_found" }, origin, config);
        }
        return json(res, 404, { error: "not_found" }, origin, config);
      }

      const jobMatch = req.url.match(/^\/v1\/jobs\/([^/]+)(?:\/(resume|cancel))?$/);
      if (jobMatch && deps.jobRuntime) {
        const jobId = jobMatch[1];
        const action = jobMatch[2];
        if (!jobId) return json(res, 404, { error: "job_not_found" }, origin, config);
        const job = await deps.jobRuntime.get(jobId);
        if (!job || job.ownerKeyId !== auth.keyId) {
          return json(res, 404, { error: "job_not_found" }, origin, config);
        }
        if (req.method === "GET" && !action) {
          return json(res, 200, job, origin, config);
        }
        if (req.method === "POST" && action === "resume") {
          try { return json(res, 202, await deps.jobRuntime.resume(jobId), origin, config); }
          catch (error) { return json(res, 409, { error: "job_resume_failed", message: error instanceof Error ? error.message : "Resume failed" }, origin, config); }
        }
        if (req.method === "POST" && action === "cancel") {
          const cancelled = await deps.jobRuntime.cancel(jobId);
          return cancelled ? json(res, 202, { id: jobId, status: "cancelled" }, origin, config) : json(res, 409, { error: "job_not_running" }, origin, config);
        }
      }

      if (req.method === "GET" && req.url === "/v1/jobs") {
        if (!deps.jobRuntime) return json(res, 503, { error: "job_runtime_unavailable" }, origin, config);
        const jobs = (await deps.jobRuntime.list()).filter((item) => item.ownerKeyId === auth.keyId);
        return json(res, 200, { jobs }, origin, config);
      }

      if (req.method === "POST" && req.url === "/v1/jobs") {
        if (!deps.jobRuntime) return json(res, 503, { error: "job_runtime_unavailable" }, origin, config);
        const parsed = validateAgentRunInput(await body(req, maxBytes));
        if (!parsed.valid) return json(res, 400, { error: parsed.error }, origin, config);
        const input = parsed.input;
        const selectionError = modelSelectionError(input);
        if (selectionError) return json(res, selectionError.status, { error: selectionError.error }, origin, config);
        if (!input.task?.trim()) return json(res, 400, { error: "task_required" }, origin, config);
        const assistantSchedulerForJob = getAssistantScheduler();
        if (assistantSchedulerForJob) {
          const scheduled = await handleAssistantChat({
            text: input.task,
            destination: { platform: "api", channelId: auth.keyId, ownerKeyId: auth.keyId },
            scheduler: assistantSchedulerForJob,
          });
          if (scheduled) return json(res, 202, { status: "scheduled", message: scheduled }, origin, config);
        }
        try { usage.consume(auth.keyId); } catch { return json(res, 429, { error: "quota_exceeded" }, origin, config); }
        try {
          const media = await prepareApiMedia(input);
          const job = await deps.jobRuntime.submit({
            task: media.task,
            ...(input.modelRouteId !== undefined ? { modelRouteId: input.modelRouteId } : {}),
            ownerKeyId: auth.keyId,
            ...(media.context ? { context: media.context } : {}),
            ...(media.images?.length ? { images: media.images } : {}),
            ...(normalizeAcceptanceCriteria(input.acceptanceCriteria)?.length ? { acceptanceCriteria: normalizeAcceptanceCriteria(input.acceptanceCriteria) } : {}),
          });
          return json(res, 202, job, origin, config);
        } catch (error) {
          return json(res, 502, { error: "job_submit_failed", message: error instanceof Error ? error.message : "Job submission failed" }, origin, config);
        }
      }

      if (req.method === "GET" && req.url.startsWith("/v1/usage")) {
        return json(res, 200, usage.get(auth.keyId), origin, config);
      }

      return json(res, 404, { error: "not_found" }, origin, config);
    } catch (error) {
      if (error instanceof Error && error.message === "Request body too large.") {
        return json(res, 413, { error: "request_body_too_large" }, origin, config);
      }
      if (error instanceof SyntaxError) {
        return json(res, 400, { error: "invalid_json" }, origin, config);
      }
      return json(res, 500, { error: "internal_error" }, origin, config);
    }
  });
  if (cronScheduler) {
    server.on("listening", () => {
      void (async () => {
        try {
          await cronScheduler.recover();
          if (cronClosed) return;
          await cronScheduler.tick();
          if (cronClosed) return;
          cronTimer = setInterval(() => { void cronScheduler.tick().catch(() => undefined); }, 1_000);
        } catch {
          // Fail closed: do not dispatch scheduled work if recovery could not complete.
        }
      })();
    });
    server.on("close", () => {
      cronClosed = true;
      if (cronTimer) clearInterval(cronTimer);
      cronTimer = undefined;
    });
  }
  attachHttpServerGuards(server);
  return server;
}
