import { randomUUID } from "node:crypto";
import { redactSecrets } from "../security/guard.js";
import type { ApprovalRequest } from "./approval.js";

export interface PendingApproval {
  id: string;
  runId: string;
  principalId: string;
  toolName: string;
  input: Record<string, unknown>;
  actionHash: string;
  risk: ApprovalRequest["risk"];
  createdAt: string;
  expiresAt: string;
}

type Decision = "approve" | "deny";
type Entry = {
  request: PendingApproval;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  signal?: AbortSignal;
  abortHandler?: () => void;
};

/**
 * In-process approval broker for authenticated API clients.
 * Pending decisions are intentionally not restored after process restart:
 * a lost waiter fails closed and the job must be inspected/restarted by its owner.
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, Entry>();

  constructor(private readonly ttlMs = 5 * 60_000) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 60 * 60_000) {
      throw new Error("Approval TTL must be between 1000 and 3600000 milliseconds.");
    }
  }

  readonly handle = (request: ApprovalRequest): Promise<boolean> => {
    const principalId = request.principalId?.trim();
    if (!principalId) return Promise.resolve(false);
    const ownerPending = [...this.pending.values()].filter((entry) => entry.request.principalId === principalId).length;
    if (ownerPending >= 32 || this.pending.size >= 1_024) return Promise.resolve(false);

    const id = randomUUID();
    const createdAt = new Date();
    const pending: PendingApproval = {
      id,
      runId: request.runId,
      principalId,
      toolName: request.toolName,
      input: redactSecrets(structuredClone(request.input)) as Record<string, unknown>,
      actionHash: request.actionHash,
      risk: request.risk,
      createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + this.ttlMs).toISOString(),
    };

    return new Promise<boolean>((resolve) => {
      const entry: Entry = {
        request: pending,
        resolve,
        settled: false,
        timer: setTimeout(() => this.finish(id, false), this.ttlMs),
        ...(request.signal ? { signal: request.signal } : {}),
      };
      entry.timer.unref?.();
      this.pending.set(id, entry);
      const signal = request.signal;
      if (signal?.aborted) {
        this.finish(id, false);
      } else if (signal) {
        entry.abortHandler = () => this.finish(id, false);
        signal.addEventListener("abort", entry.abortHandler, { once: true });
      }
    });
  };

  list(principalId: string): PendingApproval[] {
    const now = Date.now();
    return [...this.pending.values()]
      .filter((entry) => !entry.settled && entry.request.principalId === principalId && Date.parse(entry.request.expiresAt) > now)
      .map((entry) => ({ ...entry.request, input: structuredClone(entry.request.input) }));
  }

  decide(id: string, principalId: string, actionHash: string, decision: Decision): "decided" | "not_found" | "hash_mismatch" {
    const entry = this.pending.get(id);
    if (!entry || entry.settled || entry.request.principalId !== principalId) return "not_found";
    if (Date.parse(entry.request.expiresAt) <= Date.now()) {
      this.finish(id, false);
      return "not_found";
    }
    if (entry.request.actionHash !== actionHash) return "hash_mismatch";
    this.finish(id, decision === "approve");
    return "decided";
  }

  private finish(id: string, approved: boolean): void {
    const entry = this.pending.get(id);
    if (!entry || entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    if (entry.signal && entry.abortHandler) entry.signal.removeEventListener("abort", entry.abortHandler);
    this.pending.delete(id);
    entry.resolve(approved);
  }
}
