import { randomUUID, timingSafeEqual } from "node:crypto";
import type { ApprovalHandler, ApprovalRequest } from "../agent/approval.js";
import { redactSecrets } from "../security/guard.js";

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

interface Entry {
  request: PendingApproval;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Process-local approval broker. Decisions are bound to the authenticated
 * principal and immutable action hash. A restart intentionally fails closed:
 * outstanding promises are lost and no action is implicitly approved.
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, Entry>();

  constructor(private readonly ttlMs = 5 * 60_000, private readonly now = () => Date.now()) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 60 * 60_000) {
      throw new Error("Approval TTL must be between 1000ms and 3600000ms");
    }
  }

  readonly handler: ApprovalHandler = async (request) => {
    if (!request.principalId?.trim()) return false;
    const id = randomUUID();
    const createdAt = this.now();
    const pending: PendingApproval = {
      id,
      runId: request.runId,
      principalId: request.principalId,
      toolName: request.toolName,
      input: redactSecrets(structuredClone(request.input)) as Record<string, unknown>,
      actionHash: request.actionHash,
      risk: request.risk,
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + this.ttlMs).toISOString(),
    };
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve(false);
      }, this.ttlMs);
      timer.unref?.();
      this.pending.set(id, { request: pending, resolve, timer });
    });
  };

  list(principalId: string): PendingApproval[] {
    this.expire();
    return [...this.pending.values()]
      .filter((entry) => entry.request.principalId === principalId)
      .map((entry) => structuredClone(entry.request));
  }

  decide(input: { id: string; principalId: string; actionHash: string; approved: boolean }): boolean {
    this.expire();
    const entry = this.pending.get(input.id);
    if (!entry || entry.request.principalId !== input.principalId) return false;
    const expected = Buffer.from(entry.request.actionHash, "utf8");
    const actual = Buffer.from(input.actionHash, "utf8");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return false;
    this.pending.delete(input.id);
    clearTimeout(entry.timer);
    entry.resolve(input.approved);
    return true;
  }

  close(): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.resolve(false);
    }
  }

  private expire(): void {
    const now = this.now();
    for (const [id, entry] of this.pending) {
      if (Date.parse(entry.request.expiresAt) <= now) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.resolve(false);
      }
    }
  }
}
