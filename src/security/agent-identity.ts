import { createHmac, timingSafeEqual } from "node:crypto";

export interface AgentMessageEnvelope<T = unknown> {
  version: 1;
  agentId: string;
  audience: string;
  messageId: string;
  issuedAt: number;
  expiresAt: number;
  payload: T;
  signature: string;
}

export interface AgentIdentityKeyring {
  keys: Readonly<Record<string, Buffer>>;
}

export interface AgentMessageVerificationOptions {
  audience: string;
  now?: number;
  maxClockSkewMs?: number;
  maxLifetimeMs?: number;
  replayWindowMs?: number;
}

function assertIdentifier(value: string, label: string): void {
  if (!value || value.length > 200 || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${label}`);
  }
}

function canonical(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonical(record[key])).join(",") + "}";
}

function signingBytes(envelope: Omit<AgentMessageEnvelope, "signature">): Buffer {
  return Buffer.from("SOFIA_AGENT_MESSAGE_V1\n" + canonical(envelope), "utf8");
}

function signatureFor(envelope: Omit<AgentMessageEnvelope, "signature">, key: Buffer): string {
  if (key.length < 32) throw new Error("Agent identity keys must be at least 32 bytes");
  return createHmac("sha256", key).update(signingBytes(envelope)).digest("base64url");
}

export function signAgentMessage<T>(input: {
  agentId: string;
  audience: string;
  messageId: string;
  payload: T;
  issuedAt: number;
  expiresAt: number;
  key: Buffer;
}): AgentMessageEnvelope<T> {
  assertIdentifier(input.agentId, "agent ID");
  assertIdentifier(input.audience, "audience");
  assertIdentifier(input.messageId, "message ID");
  if (!Number.isSafeInteger(input.issuedAt) || !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt <= input.issuedAt) {
    throw new Error("Invalid agent message validity interval");
  }
  const unsigned: Omit<AgentMessageEnvelope<T>, "signature"> = {
    version: 1,
    agentId: input.agentId,
    audience: input.audience,
    messageId: input.messageId,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    payload: input.payload,
  };
  return { ...unsigned, signature: signatureFor(unsigned, input.key) };
}

export class AgentMessageReplayGuard {
  private readonly seen = new Map<string, number>();

  constructor(private readonly maxEntries = 100_000) {
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
      throw new Error("maxEntries must be a positive safe integer");
    }
  }

  accept(agentId: string, messageId: string, expiresAt: number, now: number): boolean {
    for (const [key, expiry] of this.seen) {
      if (expiry <= now) this.seen.delete(key);
    }
    const key = agentId + "\n" + messageId;
    if (this.seen.has(key)) return false;
    if (this.seen.size >= this.maxEntries) return false;
    this.seen.set(key, expiresAt);
    return true;
  }

  get size(): number { return this.seen.size; }
}

export function verifyAgentMessage<T>(
  envelope: AgentMessageEnvelope<T>,
  keyring: AgentIdentityKeyring,
  replayGuard: AgentMessageReplayGuard,
  options: AgentMessageVerificationOptions,
): { valid: true; agentId: string; payload: T } | { valid: false; reason: string } {
  const now = options.now ?? Date.now();
  const maxClockSkewMs = options.maxClockSkewMs ?? 30_000;
  const maxLifetimeMs = options.maxLifetimeMs ?? 5 * 60_000;
  const replayWindowMs = options.replayWindowMs ?? maxLifetimeMs;
  if (![now, maxClockSkewMs, maxLifetimeMs, replayWindowMs].every(Number.isFinite) ||
      maxClockSkewMs < 0 || maxLifetimeMs <= 0 || replayWindowMs <= 0) {
    return { valid: false, reason: "invalid_verification_options" };
  }
  try {
    assertIdentifier(envelope.agentId, "agent ID");
    assertIdentifier(envelope.audience, "audience");
    assertIdentifier(envelope.messageId, "message ID");
  } catch {
    return { valid: false, reason: "invalid_envelope_identity" };
  }
  if (envelope.version !== 1 || envelope.audience !== options.audience) {
    return { valid: false, reason: "unsupported_version_or_wrong_audience" };
  }
  if (!Number.isSafeInteger(envelope.issuedAt) || !Number.isSafeInteger(envelope.expiresAt) ||
      envelope.expiresAt <= envelope.issuedAt ||
      envelope.issuedAt > now + maxClockSkewMs ||
      envelope.expiresAt < now - maxClockSkewMs ||
      envelope.expiresAt - envelope.issuedAt > maxLifetimeMs) {
    return { valid: false, reason: "message_expired_or_outside_validity_window" };
  }
  const key = keyring.keys[envelope.agentId];
  if (!key || key.length < 32) return { valid: false, reason: "unknown_agent_or_invalid_key" };
  let supplied: Buffer;
  let expected: Buffer;
  try {
    supplied = Buffer.from(envelope.signature, "base64url");
    const { signature: _signature, ...unsigned } = envelope;
    expected = Buffer.from(signatureFor(unsigned, key), "base64url");
  } catch {
    return { valid: false, reason: "malformed_signature" };
  }
  if (supplied.toString("base64url") !== envelope.signature || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return { valid: false, reason: "invalid_signature" };
  }
  if (!replayGuard.accept(envelope.agentId, envelope.messageId, Math.max(envelope.expiresAt, now + replayWindowMs), now)) {
    return { valid: false, reason: "replayed_or_replay_capacity_exhausted" };
  }
  return { valid: true, agentId: envelope.agentId, payload: envelope.payload };
}
