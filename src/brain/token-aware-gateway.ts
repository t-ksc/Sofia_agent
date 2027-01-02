import { randomUUID } from "node:crypto";

import { logSofia } from "./runtime-log.js";
import {
  emptyOutputRetryLimit,
  packingOutputHeadroom,
  phaseOutputCap,
} from "./inference-limits.js";
import {
  BudgetError,
  TokenBudget,
  type Reservation,
  type TokenUsage,
} from "./token-budget.js";

export type BrainPhase =
  | "understand"
  | "respond"
  | "plan"
  | "replan"
  | "implement"
  | "diagnose"
  | "review"
  | "finalize"
  | "subagent";

export interface PromptCore {
  instructions: string;
  task: string;
  acceptanceCriteria: readonly string[];
  state: unknown;
  toolSchemas: readonly unknown[];
}

export interface EvidenceChunk {
  id: string;
  relevance: number;
  text: string;
}

export interface PackedPrompt {
  core: PromptCore;
  evidence: readonly EvidenceChunk[];
  /** Screenshots for visual observation; routed only to vision-capable routes. */
  images?: ReadonlyArray<{ mediaType: "image/png" | "image/jpeg" | "image/webp"; base64: string }>;
}

export interface ProviderReply {
  value: unknown;
  usage: TokenUsage;
  finishReason: "complete" | "length";
}

export interface PreparedCall {
  inputTokensUpperBound: number;
  invoke(options: {
    signal: AbortSignal;
    maxOutputTokens: number;
    requestId: string;
    maxAttempts: 1;
    recoverTruncated?: boolean;
  }): Promise<ProviderReply>;
}

export interface InternalRoute {
  id: string;
  budgetKey: string;
  qualityTier: number;
  capabilities: readonly string[];
  contextWindow: number;
  maxOutputTokens: number;
  hardOutputCap: boolean;
  prepare(prompt: PackedPrompt): PreparedCall;
}

export interface InferenceRequest {
  phase: BrainPhase;
  minimumQualityTier: number;
  requiredCapabilities: readonly string[];
  core: PromptCore;
  evidence: readonly EvidenceChunk[];
  images?: PackedPrompt["images"];
}

export class MeteredProviderError extends Error {
  constructor(
    readonly usage: TokenUsage,
    readonly safeReason?: string,
  ) {
    super("Provider request failed with known usage");
    this.name = "MeteredProviderError";
  }
}

export class GatewayError extends Error {
  constructor(
    readonly code:
      | "no_eligible_route"
      | "no_available_budget"
      | "cancelled_or_timed_out"
      | "invalid_usage"
      | "provider_cap_exceeded"
      | "incomplete_output"
      | "model_call_failed",
    readonly reason?: string,
  ) {
    super(reason ? `${code}: ${reason}` : code);
    this.name = "GatewayError";
  }
}

function safeProviderFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const finishReason = message.match(/finish_reason=([A-Za-z_]{1,32})/)?.[1]?.toLowerCase();
  if (/provider_thinking_only_output|thinking[-_ ]only|only thinking blocks/i.test(message)) return "provider_thinking_only_output";
  if (/Model gateway returned a refusal response/i.test(message)) return "provider_refusal";
  if (/Provider did not return token usage/i.test(message)) return "provider_missing_usage";
  if (/temporarily unavailable|recovery probe already in progress/i.test(message)) return "provider_circuit_open";
  if (/invalid arguments for tool call/i.test(message)) return "provider_bad_tool_args";
  if (/Model gateway returned no usable content/i.test(message)) {
    return finishReason && /^[a-z_]{1,32}$/.test(finishReason)
      ? `provider_empty_content_finish_${finishReason}`
      : "provider_empty_content";
  }
  const status = message.match(/Model gateway request failed \((\d{3})\)/i)?.[1];
  if (status) {
    const reasons: Record<string, string> = {
      "400":"provider_http_400_bad_request","401":"provider_http_401_authentication_failed",
      "402":"provider_http_402_billing_or_credits","403":"provider_http_403_access_denied",
      "404":"provider_http_404_model_or_endpoint_not_found","408":"provider_http_408_request_timeout",
      "409":"provider_http_409_conflict","413":"provider_http_413_request_too_large",
      "422":"provider_http_422_invalid_request","429":"provider_http_429_rate_or_quota_limit",
      "500":"provider_http_500_server_error","502":"provider_http_502_bad_gateway",
      "503":"provider_http_503_unavailable","504":"provider_http_504_gateway_timeout",
    };
    const base = reasons[status] ?? `provider_http_${status}`;
    const diagnostic = message.match(/: ((?:(?:type|code)=[a-zA-Z0-9_.-]+)(?: (?:type|code)=[a-zA-Z0-9_.-]+)*)$/)?.[1];
    return (diagnostic ? `${base}_${diagnostic.replaceAll(" ", "_")}` : base).slice(0, 300);
  }
  if (/timed? ?out|timeout|aborted/i.test(message)) return "provider_timeout";
  if (/fetch failed|network|econnreset|enotfound|eai_again/i.test(message)) return "provider_network_error";
  if (/invalid json|no message|empty response|non-json/i.test(message)) return "provider_invalid_response";
  return "provider_error";
}

class ContextTooLarge extends Error {}

function configuredPhaseOutputCap(phase: BrainPhase, routeMaxOutputTokens: number): number {
  const caps = [phaseOutputCap(phase), routeMaxOutputTokens > 0 ? routeMaxOutputTokens : undefined]
    .filter((value): value is number => value !== undefined && value > 0);
  return caps.length ? Math.min(...caps) : 0;
}

function isRecoverableOutputFailure(reason: string | undefined): boolean {
  if (!reason) return false;
  if (reason === "provider_invalid_response" || reason === "provider_empty_content" ||
      reason === "provider_thinking_only_output" || reason === "provider_output_truncated") {
    return true;
  }
  return reason.startsWith("provider_empty_content_finish_");
}

function validateCount(prepared: PreparedCall): PreparedCall {
  if (
    !Number.isSafeInteger(prepared.inputTokensUpperBound) ||
    prepared.inputTokensUpperBound < 0
  ) {
    throw new Error("Invalid tokenizer result");
  }
  return prepared;
}

function packContext(
  route: InternalRoute,
  request: InferenceRequest,
  maxOutputTokens: number,
): PreparedCall {
  const outputHeadroom = packingOutputHeadroom(
    maxOutputTokens > 0 ? maxOutputTokens : undefined,
    route.contextWindow,
  );
  const inputLimit = Math.max(0, route.contextWindow - outputHeadroom);

  if (inputLimit < 1) throw new ContextTooLarge();

  const selected: EvidenceChunk[] = [];
  const prepare = (evidence: readonly EvidenceChunk[]) =>
    validateCount(route.prepare({ core: request.core, evidence: [...evidence], ...(request.images?.length ? { images: request.images } : {}) }));

  let prepared = prepare(selected);
  if (prepared.inputTokensUpperBound > inputLimit) throw new ContextTooLarge();

  const seen = new Set<string>();
  const candidates = request.evidence
    .filter(
      (chunk) =>
        chunk.id.length > 0 &&
        Number.isFinite(chunk.relevance) &&
        chunk.relevance > 0 &&
        chunk.relevance <= 1 &&
        chunk.text.length <= 12_000,
    )
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, 64);

  for (const chunk of candidates) {
    if (seen.has(chunk.id)) continue;
    seen.add(chunk.id);
    const candidate = prepare([...selected, chunk]);
    if (candidate.inputTokensUpperBound <= inputLimit) {
      selected.push(chunk);
      prepared = candidate;
    }
  }

  return prepared;
}

function observeWithAbort<T>(
  work: Promise<T>,
  signal: AbortSignal,
  onAbort: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const cleanup = () => signal.removeEventListener("abort", aborted);

    const aborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      onAbort();
      reject(new GatewayError("cancelled_or_timed_out"));
    };

    work.then(
      (value) => {
        if (settled) return;
        cleanup();
        if (signal.aborted) aborted();
        else {
          settled = true;
          resolve(value);
        }
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );

    if (signal.aborted) aborted();
    else signal.addEventListener("abort", aborted, { once: true });
  });
}

const DEFAULT_UNMEASURED_ROUTE_LATENCY_MS = 1_000;
const LATENCY_SCORE_BUCKET_MS = 100;
const LATENCY_EWMA_ALPHA = 0.25;

function phasePrioritizesLatency(phase: BrainPhase): boolean {
  return phase === "understand" || phase === "respond" || phase === "finalize";
}

export class TokenAwareGateway {
  private readonly routeFailures = new Map<string, number>();
  private readonly routeOpenUntil = new Map<string, number>();
  /** Process-local EWMA; provider latency is learned from completed calls only. */
  private readonly routeLatencyEwmaMs = new Map<string, number>();

  private recordRouteLatency(routeId: string, elapsedMs: number, phase: BrainPhase): void {
    const sample = Math.max(1, elapsedMs);
    const previous = this.routeLatencyEwmaMs.get(routeId);
    const next = previous === undefined
      ? sample
      : previous * (1 - LATENCY_EWMA_ALPHA) + sample * LATENCY_EWMA_ALPHA;
    this.routeLatencyEwmaMs.set(routeId, next);
    logSofia("brain.route.latency", {
      phase,
      routeId,
      latencyMs: sample,
      latencyEwmaMs: Math.round(next),
    });
  }

  constructor(
    private readonly budget: TokenBudget,
    private readonly routes: readonly InternalRoute[],
    private readonly timeoutMs = 300_000,
    private readonly routeRecoveryCooldownMs = 30_000,
  ) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
      throw new Error("Invalid model timeout");
    }
    if (!Number.isSafeInteger(routeRecoveryCooldownMs) || routeRecoveryCooldownMs < 1 || routeRecoveryCooldownMs > 2_147_483_647) {
      throw new Error("Invalid route recovery cooldown");
    }
  }

  async generate(
    request: InferenceRequest,
    callerSignal?: AbortSignal,
  ): Promise<unknown> {
    const result = await this.generateMetered(request, callerSignal);
    return result.value;
  }

  async generateMetered(
    request: InferenceRequest,
    callerSignal?: AbortSignal,
  ): Promise<{ value: unknown; usage: TokenUsage }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([callerSignal, timeout])
      : timeout;

    signal.throwIfAborted();
    const input = structuredClone(request);

    const candidates: Array<{
      route: InternalRoute;
      prepared: PreparedCall;
      maxOutputTokens: number;
      score: bigint;
      missingCapabilities: string[];
    }> = [];
    const degraded: Array<{
      route: InternalRoute;
      prepared: PreparedCall;
      maxOutputTokens: number;
      score: bigint;
      missingCapabilities: string[];
    }> = [];
    // Aggregate rejection diagnostics are safe: no prompt, credentials, or provider data.
    const rejected = {
      circuitOpen: 0,
      outputCap: 0,
      qualityTier: 0,
      capabilities: 0,
      outputLimit: 0,
      contextTooLarge: 0,
    };

    for (const route of this.routes) {
      const now = Date.now();
      const openUntil = this.routeOpenUntil.get(route.id) ?? 0;
      if (openUntil > now) {
        rejected.circuitOpen += 1;
        continue;
      }
      if (openUntil > 0) {
        this.routeOpenUntil.delete(route.id);
        this.routeFailures.delete(route.id);
      }
      const failures = this.routeFailures.get(route.id) ?? 0;

      if (!route.hardOutputCap) {
        rejected.outputCap += 1;
        continue;
      }
      if (route.qualityTier < input.minimumQualityTier) {
        rejected.qualityTier += 1;
        continue;
      }
      const missingCapabilities = input.requiredCapabilities.filter((capability) =>
        !route.capabilities.includes(capability),
      );
      // Image input must go to a route that declares vision; never silently drop it on a text-only route.
      if (input.images?.length && !route.capabilities.includes("vision")) {
        rejected.capabilities += 1;
        continue;
      }

      const maxOutputTokens = configuredPhaseOutputCap(input.phase, route.maxOutputTokens);
      if (route.maxOutputTokens < 0) {
        rejected.outputLimit += 1;
        continue;
      }

      try {
        const prepared = packContext(route, input, maxOutputTokens);
        const estimatedCost = this.budget.estimate(route.budgetKey, {
          inputTokens: prepared.inputTokensUpperBound,
          outputTokens: maxOutputTokens > 0 ? maxOutputTokens : 0,
        });

        const latencyMs = this.routeLatencyEwmaMs.get(route.id)
          ?? DEFAULT_UNMEASURED_ROUTE_LATENCY_MS;
        const latencyWeight = phasePrioritizesLatency(input.phase)
          ? BigInt(Math.max(1, Math.ceil(latencyMs / LATENCY_SCORE_BUCKET_MS)))
          : 1n;
        const candidate = {
          route,
          prepared,
          maxOutputTokens,
          // Conversational phases optimize the cost/latency product using observed
          // provider latency. Other phases retain the existing cost-first policy.
          score: estimatedCost * BigInt(1 + failures * 4) * latencyWeight,
          missingCapabilities,
        };
        if (missingCapabilities.length === 0) candidates.push(candidate);
        else {
          rejected.capabilities += 1;
          degraded.push(candidate);
        }
      } catch (error: unknown) {
        if (!(error instanceof ContextTooLarge)) throw error;
        rejected.contextTooLarge += 1;
      }
    }

    if (candidates.length === 0 && degraded.length > 0) {
      degraded.sort((a, b) =>
        a.missingCapabilities.length - b.missingCapabilities.length ||
        (a.score < b.score ? -1 : a.score > b.score ? 1 : 0),
      );
      const bestMissing = degraded[0]!.missingCapabilities.length;
      const chosen = degraded.filter((candidate) => candidate.missingCapabilities.length === bestMissing);
      logSofia("brain.route.capability_degraded", {
        phase: input.phase,
        requiredCapabilities: [...input.requiredCapabilities],
        missingCapabilities: chosen[0]!.missingCapabilities,
        routeId: chosen[0]!.route.id,
      });
      candidates.push(...chosen);
    }

    candidates.sort((a, b) =>
      a.score < b.score ? -1 : a.score > b.score ? 1 : 0,
    );

    if (candidates.length === 0) {
      const reason = Object.entries(rejected)
        .filter(([, count]) => count > 0)
        .map(([category, count]) => category + "=" + count)
        .join(",");
      throw new GatewayError(
        "no_eligible_route",
        reason ? "route_rejections:" + reason : "no_routes_configured",
      );
    }

    let lastFailure: GatewayError | undefined;
    let attempted = 0;
    let budgetRejected = 0;

    // Try eligible routes in cost order. Empty or truncated output may retry
    // the same route without an output cap, then fall back to another route.
    const sameRouteRetries = emptyOutputRetryLimit();
    for (const candidate of candidates) {
      signal.throwIfAborted();
      for (let attempt = 0; attempt <= sameRouteRetries; attempt += 1) {
        let lease: Reservation;
        try {
          lease = this.budget.reserve(candidate.route.budgetKey, {
            inputTokens: candidate.prepared.inputTokensUpperBound,
            outputTokens: candidate.maxOutputTokens > 0 ? candidate.maxOutputTokens : 0,
          }, { enforceOutputCap: candidate.maxOutputTokens > 0 });
        } catch (error: unknown) {
          if (!(error instanceof BudgetError)) throw error;
          if (error.code === "run_stopped") throw error;
          budgetRejected += 1;
          break;
        }

        attempted += 1;
        const routeStartedAt = Date.now();
        try {
          const reply = await observeWithAbort(
            candidate.prepared.invoke({
              signal,
              maxOutputTokens: attempt === 0 ? candidate.maxOutputTokens : 0,
              requestId: randomUUID(),
              maxAttempts: 1,
              recoverTruncated: attempt > 0,
            }),
            signal,
            () => {
              // Unknown provider usage is charged at the full reservation and
              // the run is stopped to prevent unmetered retries after timeout.
              lease.settle();
              this.budget.stop();
            },
          );

          const settled = lease.settle(reply.usage);
          if (!settled.usageKnown) throw new GatewayError("invalid_usage");
          if (settled.reservationExceeded) {
            logSofia("brain.budget.reservation_exceeded", {
              phase: input.phase,
              routeId: candidate.route.id,
              reservedOutputTokens: candidate.maxOutputTokens,
              inputTokens: reply.usage.inputTokens,
              outputTokens: reply.usage.outputTokens,
              enforcedOutputCap: candidate.maxOutputTokens > 0,
            });
          }
          if (settled.capExceeded) throw new GatewayError("provider_cap_exceeded");
          if (settled.budgetExceeded) throw new GatewayError("no_available_budget", "owner_budget_exhausted");
          if (reply.finishReason !== "complete") throw new GatewayError("incomplete_output");

          this.routeFailures.delete(candidate.route.id);
          this.routeOpenUntil.delete(candidate.route.id);
          this.recordRouteLatency(candidate.route.id, Date.now() - routeStartedAt, input.phase);
          return { value: reply.value, usage: reply.usage };
        } catch (error: unknown) {
          const meteredUsage = error instanceof MeteredProviderError
            ? error.usage
            : error && typeof error === "object" && "usage" in error
              ? (error as { usage?: TokenUsage }).usage
              : undefined;
          lease.settle(meteredUsage);

          if (signal.aborted) throw new GatewayError("cancelled_or_timed_out");

          const id = candidate.route.id;
          const failures = (this.routeFailures.get(id) ?? 0) + 1;
          this.routeFailures.set(id, failures);
          if (failures >= 2) this.routeOpenUntil.set(id, Date.now() + this.routeRecoveryCooldownMs);

          const reason = error instanceof GatewayError
            ? (error.code === "incomplete_output" ? "provider_output_truncated" : `gateway_${error.code}`)
            : error instanceof MeteredProviderError && error.safeReason
              ? error.safeReason
              : safeProviderFailureReason(error instanceof Error ? error : error);
          console.error("[Sofia Brain provider failure]", {
            reason,
            phase: input.phase,
            routeId: candidate.route.id,
            attempt: attempt + 1,
          });

          const failure = error instanceof GatewayError && error.code !== "incomplete_output"
            ? error
            : new GatewayError("model_call_failed", reason);
          lastFailure = failure;

          const recoverable = failure.code === "model_call_failed" && isRecoverableOutputFailure(failure.reason);
          const retrySameRoute = recoverable && attempt < sameRouteRetries &&
            (failure.reason === "provider_output_truncated" ||
              failure.reason === "provider_empty_content" ||
              Boolean(failure.reason?.startsWith("provider_empty_content_finish_")));
          if (retrySameRoute && !this.budget.snapshot().stopped) continue;
          if (!recoverable) throw failure;
          break;
        }
      }
    }

    if (lastFailure) throw lastFailure;
    if (budgetRejected > 0 && attempted === 0) throw new GatewayError("no_available_budget");
    throw new GatewayError("no_available_budget");
  }
}
