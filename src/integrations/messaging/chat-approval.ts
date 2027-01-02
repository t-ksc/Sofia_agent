import { randomBytes } from "node:crypto";
import type { ApprovalHandler, ApprovalRequest } from "../../agent/approval.js";
import type { JobRuntime } from "../../brain/job-runtime.js";
import { redactSecrets } from "../../security/guard.js";
import { approvalPromptThai } from "../../persona/i18n.js";
import type { SecurityAuditSink } from "../../security/audit.js";
import { isIrreversibleAction, ownerFullAccessEnabled } from "../../security/owner-access.js";

export const READ_ONLY_BROWSER_TOOLS = new Set([
  "browser.open",
  "browser.goto",
  "browser.navigate",
  "browser.observe",
  "browser.screenshot",
  "browser.close",
  "browser.profile.list",
]);

export const INTERACTIVE_BROWSER_TOOLS = new Set([
  "browser.click",
  "browser.type",
  "browser.fill",
  "browser.action",
  "browser.login",
  "browser.hover",
  "browser.search",
  "browser.profile.revoke",
  "browser.pdf",
  "browser.ask",
  "browser.otp",
  "browser.vault.fill",
]);

const APPROVAL_ID_PATTERN = /^[a-f0-9]{16,32}$/;
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const MAX_PENDING = 200;
const USED_LIMIT = 2_000;
const SENSITIVE_PATTERN = /(?:password|passwd|secret|token|otp|pin|cvv|cvc|card|iban|ssn|payment|credential)/i;

export interface ChatRunTarget {
  platform: string;
  userId: string;
  channelId: string;
  principalId: string;
  jobId?: string;
  apiRunId?: string;
  brainRunId?: string;
}

export interface ChatApprovalPrompt {
  target: ChatRunTarget;
  approvalId: string;
  text: string;
  buttons: Array<{ id: string; label: string; decision: "approve" | "deny" }>;
}

export interface ChatImageDelivery {
  target: ChatRunTarget;
  caption: string;
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

/** Platform adapter for approval prompts and image attachments. */
export interface ChatApprovalAdapter {
  readonly platform: string;
  readonly supportsButtons: boolean;
  sendApprovalPrompt(prompt: ChatApprovalPrompt): Promise<void>;
  sendImage(delivery: ChatImageDelivery): Promise<void>;
}

export interface ChatApprovalDecisionInput {
  approvalId: string;
  decision: "approve" | "deny";
  platform: string;
  userId: string;
  channelId: string;
  principalId?: string;
}

export interface ChatApprovalBrokerOptions {
  timeoutMs?: number;
  autoApproveMode?: string;
  ownerPrincipals?: Iterable<string>;
  allowSensitiveAutoApprove?: boolean;
  audit?: SecurityAuditSink;
  now?: () => number;
  onDeliveryError?: (platform: string) => void;
  onApprovalWait?: (event: { waiting: boolean; runId: string; principalId?: string }) => void;
}

interface PendingApproval {
  id: string;
  request: ApprovalRequest;
  target: ChatRunTarget;
  expiresAt: number;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingOwnerText {
  principalId: string;
  platform?: string;
  userId?: string;
  channelId?: string;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function isInteractiveBrowserTool(toolName: string): boolean {
  if (INTERACTIVE_BROWSER_TOOLS.has(toolName)) return true;
  return toolName.startsWith("browser.") && !READ_ONLY_BROWSER_TOOLS.has(toolName);
}

export function isComputerSafetyTool(toolName: string): boolean {
  return toolName === "computer.send" || toolName === "computer.purchase" || toolName === "computer.delete";
}

export function parseChatApprovalText(content: string): { decision: "approve" | "deny"; approvalId: string } | undefined {
  const trimmed = content.trim();
  const match = /^(?:\/)?(approve|deny)(?:\s+|:)([a-f0-9]{16,32})$/i.exec(trimmed);
  if (!match) return undefined;
  return { decision: match[1]!.toLowerCase() === "approve" ? "approve" : "deny", approvalId: match[2]!.toLowerCase() };
}

export function parseChatApprovalButton(customId: string): { decision: "approve" | "deny"; approvalId: string } | undefined {
  const match = /^sofia:(approve|deny):([a-f0-9]{16,32})$/.exec(customId);
  if (!match) return undefined;
  return { decision: match[1] as "approve" | "deny", approvalId: match[2]! };
}

export function isSensitiveBrowserAction(request: ApprovalRequest): boolean {
  const selector = typeof request.input.selector === "string" ? request.input.selector : "";
  const text = [request.input.text, request.input.value, request.input.selector]
    .filter((value) => typeof value === "string")
    .join(" ");
  return SENSITIVE_PATTERN.test(selector) || SENSITIVE_PATTERN.test(text);
}

function redactTypedText(request: ApprovalRequest): string | undefined {
  const raw = typeof request.input.text === "string" ? request.input.text
    : typeof request.input.value === "string" ? request.input.value
      : undefined;
  if (raw === undefined) return undefined;
  if (isSensitiveBrowserAction(request)) return "[REDACTED]";
  const redacted = String(redactSecrets(raw));
  return redacted.length > 200 ? redacted.slice(0, 200) + "…" : redacted;
}

export function formatChatApprovalMessage(request: ApprovalRequest, approvalId: string, timeoutMs: number): string {
  const selector = typeof request.input.selector === "string" ? request.input.selector.slice(0, 200) : "(none)";
  const typed = redactTypedText(request);
  const action = typeof request.input.action === "string" ? request.input.action : undefined;
  const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
  return [
    approvalPromptThai(),
    "Sofia needs approval before this browser action.",
    "",
    "Action / การกระทำ: " + request.toolName,
    ...(action ? ["Browser action: " + action] : []),
    "Target selector / ตัวเลือก: " + selector,
    "Typed text / ข้อความที่พิมพ์: " + (typed ?? "(none)"),
    "Approval ID: " + approvalId,
    "",
    "กด Approve หรือ Deny หรือพิมพ์ approve " + approvalId + " หรือ deny " + approvalId,
    "Press Approve or Deny, or send approve " + approvalId + " or deny " + approvalId + ".",
    "หมดเวลาใน " + minutes + " นาที หากไม่มีการตอบกลับ / Expires in " + minutes + " minute(s) with no response.",
  ].join("\n").slice(0, 1900);
}

/**
 * Channel-agnostic fail-closed approval broker. Approvals bind to the original
 * requester, channel, run, principal, tool, and action hash, and are single-use.
 */
export class ChatApprovalBroker {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly pendingText = new Map<string, PendingOwnerText>();
  private readonly used = new Set<string>();
  private readonly adapters = new Map<string, ChatApprovalAdapter>();
  private readonly targets = new Map<string, ChatRunTarget>();
  private readonly owners = new Set<string>();
  private jobRuntime: JobRuntime | undefined;
  private closed = false;
  private readonly timeoutMs: number;
  private readonly now: () => number;
  private readonly autoApproveOwner: boolean;
  private allowSensitiveAutoApprove: boolean;
  private audit: SecurityAuditSink | undefined;
  private readonly waitListeners = new Set<(event: { waiting: boolean; runId: string; principalId?: string }) => void>();

  constructor(private readonly options: ChatApprovalBrokerOptions = {}) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 20 || timeoutMs > 15 * 60_000) {
      throw new Error("Invalid chat approval timeout.");
    }
    this.timeoutMs = timeoutMs;
    this.now = options.now ?? Date.now;
    this.autoApproveOwner = (options.autoApproveMode ?? process.env.SOFIA_OWNER_AUTO_APPROVE ?? "owner").trim().toLowerCase() === "owner" || ownerFullAccessEnabled();
    this.allowSensitiveAutoApprove = options.allowSensitiveAutoApprove === true;
    this.audit = options.audit;
    if (options.onApprovalWait) this.waitListeners.add(options.onApprovalWait);
    for (const principal of options.ownerPrincipals ?? []) this.owners.add(principal);
  }

  onApprovalWait(listener: (event: { waiting: boolean; runId: string; principalId?: string }) => void): () => void {
    this.waitListeners.add(listener);
    return () => this.waitListeners.delete(listener);
  }

  private notifyWait(waiting: boolean, request: ApprovalRequest): void {
    const event = { waiting, runId: request.runId, ...(request.principalId ? { principalId: request.principalId } : {}) };
    for (const listener of this.waitListeners) {
      try { listener(event); } catch { /* timeout bookkeeping must not change the approval decision */ }
    }
  }

  registerAdapter(adapter: ChatApprovalAdapter): void {
    this.adapters.set(adapter.platform, adapter);
  }

  addOwnerPrincipal(principalId: string): void {
    this.owners.add(principalId);
  }

  setAudit(audit: SecurityAuditSink | undefined): void {
    this.audit = audit;
  }

  setJobRuntime(jobRuntime: JobRuntime): void {
    this.jobRuntime = jobRuntime;
  }

  /** Discord entrypoint compatibility: register the Discord adapter and job runtime. */
  attach(options: {
    sender: { sendApprovalPrompt(prompt: { channelId: string; content: string; components: unknown[]; approvalId: string }): Promise<{ messageId: string }> };
    jobRuntime: JobRuntime;
    allowedUserIds: ReadonlySet<string>;
    allowedChannelIds: ReadonlySet<string>;
  }): void {
    this.jobRuntime = options.jobRuntime;
    // Allowed Discord users are not owners; owner principals must be provisioned separately.
    this.registerAdapter({
      platform: "discord",
      supportsButtons: true,
      sendApprovalPrompt: async (prompt) => {
        await options.sender.sendApprovalPrompt({
          channelId: prompt.target.channelId,
          content: prompt.text,
          approvalId: prompt.approvalId,
          components: prompt.buttons.length
            ? [{
                type: 1,
                components: prompt.buttons.map((button) => ({
                  type: 2,
                  style: button.decision === "approve" ? 3 : 4,
                  label: button.label,
                  custom_id: button.id,
                })),
              }]
            : [],
        });
      },
      sendImage: async () => {
        throw new Error("Discord image delivery uses the shared chat handler.");
      },
    });
    void options.allowedChannelIds;
  }

  bindJob(binding: { jobId: string; userId: string; channelId: string; principalId: string }): void {
    this.bindTarget({ platform: "discord", ...binding });
  }

  unbindJob(jobId: string): void {
    this.unbindTarget({ platform: "discord", userId: "", channelId: "", jobId });
  }

  bindTarget(target: ChatRunTarget): void {
    if (target.apiRunId && target.platform !== "api") {
      const existing = this.targets.get("api:" + target.apiRunId);
      if (existing?.platform === "api") {
        for (const [key, value] of this.targets) {
          if (value === existing) this.targets.delete(key);
        }
      }
    }
    const key = this.targetKey(target);
    this.targets.set(key, { ...target });
    if (target.brainRunId) this.targets.set("brain:" + target.brainRunId, { ...target });
    if (target.jobId) this.targets.set("job:" + target.jobId, { ...target });
    if (target.apiRunId) this.targets.set("api:" + target.apiRunId, { ...target });
  }

  attachBrainRun(match: { principalId: string; jobId?: string; apiRunId?: string }, brainRunId: string): void {
    for (const target of this.targets.values()) {
      if (target.principalId !== match.principalId) continue;
      if (match.jobId && target.jobId !== match.jobId) continue;
      if (match.apiRunId && target.apiRunId !== match.apiRunId) continue;
      target.brainRunId = brainRunId;
      this.targets.set("brain:" + brainRunId, target);
    }
  }

  unbindTarget(target: Pick<ChatRunTarget, "platform" | "userId" | "channelId" | "jobId" | "apiRunId" | "brainRunId">): void {
    for (const pending of [...this.pending.values()]) {
      if (target.jobId && pending.target.jobId === target.jobId) this.settle(pending.id, false);
      else if (target.apiRunId && pending.target.apiRunId === target.apiRunId) this.settle(pending.id, false);
      else if (target.brainRunId && pending.request.runId === target.brainRunId) this.settle(pending.id, false);
    }
    if (target.jobId) this.targets.delete("job:" + target.jobId);
    if (target.apiRunId) this.targets.delete("api:" + target.apiRunId);
    if (target.brainRunId) this.targets.delete("brain:" + target.brainRunId);
  }

  readonly handler: ApprovalHandler = async (request) => this.requestApproval(request);

  listPending(principalId: string): Array<Record<string, unknown>> {
    return [...this.pending.values()]
      .filter((item) => item.target.principalId === principalId || item.request.principalId === principalId)
      .map((item) => ({
        id: item.id,
        runId: item.request.runId,
        toolName: item.request.toolName,
        actionHash: item.request.actionHash,
        platform: item.target.platform,
        userId: item.target.userId,
        channelId: item.target.channelId,
        expiresAt: new Date(item.expiresAt).toISOString(),
        preview: formatChatApprovalMessage(item.request, item.id, this.timeoutMs),
      }));
  }

  async requestApproval(request: ApprovalRequest): Promise<boolean> {
    if (this.closed) return false;
    if (!isInteractiveBrowserTool(request.toolName) && !request.toolName.startsWith("browser.") && !isIrreversibleAction(request.toolName, request.input) && !isComputerSafetyTool(request.toolName)) return false;
    if (!isInteractiveBrowserTool(request.toolName) && request.toolName.startsWith("browser.")) {
      // Read-only browser tools should not reach approval; if they do, owners may proceed.
    }
    const target = await this.resolveTarget(request);
    if (!target) return false;
    if (request.principalId && target.principalId !== request.principalId && !target.principalId.startsWith(target.platform + ":")) {
      // Chat jobs use discord:/telegram: principals; API runs use the API key hash.
    }
    if (request.principalId && target.principalId !== request.principalId && target.platform === "api") return false;
    if (request.principalId && target.platform !== "api" && target.principalId !== request.principalId) return false;

    if (this.canAutoApprove(request, target)) {
      await this.audit?.record({
        id: randomBytes(16).toString("hex"),
        at: new Date().toISOString(),
        runId: request.runId,
        principalId: request.principalId,
        toolName: request.toolName,
        actionHash: request.actionHash,
        risk: request.risk,
        decision: "allow",
        reason: "Auto-approved interactive browser action for verified owner principal.",
        input: redactSecrets(request.input),
      });
      return true;
    }

    const adapter = this.adapters.get(target.platform);
    const approvalId = randomBytes(12).toString("hex");
    const text = formatChatApprovalMessage(request, approvalId, this.timeoutMs);
    if (adapter) {
      try {
        await adapter.sendApprovalPrompt({
          target,
          approvalId,
          text,
          buttons: adapter.supportsButtons
            ? [
                { id: "sofia:approve:" + approvalId, label: "Approve / อนุมัติ", decision: "approve" },
                { id: "sofia:deny:" + approvalId, label: "Deny / ปฏิเสธ", decision: "deny" },
              ]
            : [],
        });
      } catch {
        this.options.onDeliveryError?.(target.platform);
        return false;
      }
    } else if (target.platform !== "api") {
      return false;
    }

    this.notifyWait(true, request);
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => this.settle(approvalId, false), this.timeoutMs);
      timer.unref?.();
      this.pending.set(approvalId, {
        id: approvalId,
        request,
        target,
        expiresAt: this.now() + this.timeoutMs,
        resolve,
        timer,
      });
    });
  }

  decide(input: ChatApprovalDecisionInput | {
    approvalId: string;
    decision: "approve" | "deny";
    userId: string;
    channelId: string;
    principalId?: string;
    platform?: string;
  }): { accepted: boolean; reason: string } {
    const normalized: ChatApprovalDecisionInput = {
      approvalId: input.approvalId,
      decision: input.decision,
      platform: "platform" in input && input.platform ? input.platform : "discord",
      userId: input.userId,
      channelId: input.channelId,
      ...(input.principalId ? { principalId: input.principalId } : {}),
    };
    return this.decideBound(normalized);
  }

  private decideBound(input: ChatApprovalDecisionInput): { accepted: boolean; reason: string } {
    const approvalId = input.approvalId.toLowerCase();
    if (!APPROVAL_ID_PATTERN.test(approvalId)) return { accepted: false, reason: "invalid" };
    if (this.used.has(approvalId)) return { accepted: false, reason: "replay" };
    const pending = this.pending.get(approvalId);
    if (!pending) return { accepted: false, reason: "unknown" };
    if (pending.expiresAt <= this.now()) {
      this.settle(approvalId, false);
      return { accepted: false, reason: "timeout" };
    }
    if (input.platform !== pending.target.platform) return { accepted: false, reason: "mismatch" };
    if (input.userId !== pending.target.userId || input.channelId !== pending.target.channelId) {
      return { accepted: false, reason: "mismatch" };
    }
    if (input.principalId && input.principalId !== pending.target.principalId && input.principalId !== pending.request.principalId) {
      return { accepted: false, reason: "mismatch" };
    }
    this.settle(approvalId, input.decision === "approve");
    return { accepted: true, reason: input.decision };
  }

  async deliverImage(target: ChatRunTarget, caption: string, bytes: Uint8Array, contentType = "image/png"): Promise<void> {
    const adapter = this.adapters.get(target.platform);
    if (!adapter) throw new Error("No chat adapter is registered for " + target.platform + ".");
    await adapter.sendImage({
      target,
      caption,
      filename: "sofia-screenshot.png",
      contentType,
      bytes,
    });
  }

  findTargetByBrainRun(brainRunId: string, principalId?: string): ChatRunTarget | undefined {
    const target = this.targets.get("brain:" + brainRunId);
    if (!target) return undefined;
    if (principalId && target.principalId !== principalId && target.platform !== "telegram") return undefined;
    return target;
  }

  findTargetByApiRun(apiRunId: string): ChatRunTarget | undefined {
    return this.targets.get("api:" + apiRunId);
  }

  shutdown(): void {
    this.closed = true;
    for (const pending of [...this.pending.values()]) this.settle(pending.id, false);
    for (const pending of [...this.pendingText.values()]) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Owner reply waiter shut down."));
    }
    this.pendingText.clear();
    this.targets.clear();
  }

  private canAutoApprove(request: ApprovalRequest, target: ChatRunTarget): boolean {
    if (isComputerSafetyTool(request.toolName)) return false;
    if (!this.autoApproveOwner) return false;
    if (isIrreversibleAction(request.toolName, request.input)) return false;
    if (isSensitiveBrowserAction(request) && !this.allowSensitiveAutoApprove && !ownerFullAccessEnabled()) return false;
    return this.owners.has(target.principalId) || this.owners.has(target.platform + ":" + target.userId);
  }

  async waitForOwnerText(input: { principalId?: string; prompt: string; runId?: string }): Promise<string> {
    const principalId = input.principalId ?? "";
    const target = [...this.targets.values()].find((item) => item.principalId === principalId)
      ?? [...this.targets.values()].find((item) => item.principalId === principalId || (input.runId && item.brainRunId === input.runId));
    if (target) {
      const adapter = this.adapters.get(target.platform);
      if (adapter) {
        await adapter.sendApprovalPrompt({
          target,
          approvalId: "otp",
          text: input.prompt + "\nReply in this chat with the code or answer. Sofia will not repeat secrets.",
          buttons: [],
        });
      }
    }
    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingText.delete(principalId);
        reject(new Error("Owner reply timed out."));
      }, this.timeoutMs);
      timer.unref?.();
      this.pendingText.set(principalId, {
        principalId,
        ...(target ? { platform: target.platform, userId: target.userId, channelId: target.channelId } : {}),
        resolve,
        reject,
        timer,
      });
    });
  }

  consumeOwnerText(input: { platform: string; userId: string; channelId: string; principalId?: string; text: string }): boolean {
    const pending = [...this.pendingText.values()].find((item) =>
      (input.principalId && item.principalId === input.principalId) ||
      (item.userId === input.userId && item.channelId === input.channelId),
    );
    if (!pending) return false;
    this.pendingText.delete(pending.principalId);
    clearTimeout(pending.timer);
    pending.resolve(input.text);
    return true;
  }

  private settle(approvalId: string, approved: boolean): void {
    const pending = this.pending.get(approvalId);
    if (!pending) return;
    this.pending.delete(approvalId);
    clearTimeout(pending.timer);
    this.notifyWait(false, pending.request);
    this.used.add(approvalId);
    if (this.used.size > USED_LIMIT) {
      const first = this.used.values().next().value;
      if (first) this.used.delete(first);
    }
    pending.resolve(approved);
  }

  private targetKey(target: ChatRunTarget): string {
    return [target.platform, target.userId, target.channelId, target.jobId ?? target.apiRunId ?? target.brainRunId ?? ""].join(":");
  }

  private async resolveTarget(request: ApprovalRequest): Promise<ChatRunTarget | undefined> {
    const direct = this.targets.get("brain:" + request.runId);
    if (direct) return direct;
    if (this.jobRuntime && request.principalId) {
      for (let attempt = 0; attempt < 40; attempt += 1) {
        for (const target of this.targets.values()) {
          if (!target.jobId || target.principalId !== request.principalId) continue;
          const job = await this.jobRuntime.get(target.jobId);
          if (job?.status === "running" && job.snapshot?.runId === request.runId) {
            target.brainRunId = request.runId;
            this.targets.set("brain:" + request.runId, target);
            return target;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    const principalMatches = [...new Set([...this.targets.values()].filter((target) => target.principalId === request.principalId))];
    if (principalMatches.length === 1) {
      const target = principalMatches[0]!;
      target.brainRunId = request.runId;
      this.targets.set("brain:" + request.runId, target);
      return target;
    }
    if (request.principalId && this.adapters.has("api")) {
      const apiTarget: ChatRunTarget = {
        platform: "api",
        userId: request.principalId,
        channelId: request.runId,
        principalId: request.principalId,
        brainRunId: request.runId,
      };
      this.bindTarget(apiTarget);
      return apiTarget;
    }
    return undefined;
  }
}

export { ChatApprovalBroker as DiscordApprovalBroker };
