import { randomBytes, timingSafeEqual } from "node:crypto";

export interface LiveViewGrant {
  token: string;
  sessionId: string;
  principalId: string;
  takeover: boolean;
  expiresAt: number;
}

export class LiveViewTokenStore {
  private readonly grants = new Map<string, LiveViewGrant>();

  constructor(
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  issue(input: { sessionId: string; principalId: string; takeover: boolean; ttlMs?: number }): LiveViewGrant {
    this.prune();
    const token = randomBytes(24).toString("hex");
    const grant: LiveViewGrant = {
      token,
      sessionId: input.sessionId,
      principalId: input.principalId,
      takeover: input.takeover,
      expiresAt: this.now() + (input.ttlMs ?? this.ttlMs),
    };
    this.grants.set(token, grant);
    return grant;
  }

  redeem(token: string | undefined): LiveViewGrant | undefined {
    if (!token || !/^[a-f0-9]{48}$/.test(token)) return undefined;
    this.prune();
    const grant = this.grants.get(token);
    if (!grant) return undefined;
    if (grant.expiresAt <= this.now()) {
      this.grants.delete(token);
      return undefined;
    }
    return grant;
  }

  revokeSession(sessionId: string): void {
    for (const [token, grant] of this.grants) {
      if (grant.sessionId === sessionId) this.grants.delete(token);
    }
  }

  equal(a: string, b: string): boolean {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  }

  private prune(): void {
    const now = this.now();
    for (const [token, grant] of this.grants) {
      if (grant.expiresAt <= now) this.grants.delete(token);
    }
  }
}
