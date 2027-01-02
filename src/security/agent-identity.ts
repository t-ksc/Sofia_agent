import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";

export interface AgentIdentity {
  version: 1;
  agentId: string;
  keyId: string;
  publicKey: string;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

export interface AgentIdentityKeyPair {
  privateKey: string;
  publicKey: string;
}

export interface AgentIdentityProof {
  version: 1;
  agentId: string;
  keyId: string;
  audience: string;
  challenge: string;
  issuedAt: number;
  signature: string;
}

function canonical(value: object): string {
  return JSON.stringify(value);
}

function fingerprint(publicKey: string): string {
  return createHash("sha256").update(publicKey).digest("hex");
}

function publicKeyObject(value: string): KeyObject {
  return createPublicKey(value);
}

export function generateAgentIdentityKeyPair(): AgentIdentityKeyPair {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

export function createAgentIdentity(input: {
  agentId: string;
  publicKey: string;
  privateKey: string;
  ttlMs?: number;
  now?: number;
}): AgentIdentity {
  const agentId = input.agentId.trim();
  const ttlMs = input.ttlMs ?? 365 * 24 * 60 * 60 * 1000;
  if (!agentId || !input.privateKey || !input.publicKey || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) {
    throw new Error("Agent identity requires an agent ID, a key pair, and a positive lifetime.");
  }
  const now = input.now ?? Date.now();
  const unsigned = {
    version: 1 as const,
    agentId,
    keyId: fingerprint(input.publicKey),
    publicKey: input.publicKey,
    issuedAt: now,
    expiresAt: now + ttlMs,
  };
  const signature = cryptoSign(null, Buffer.from(canonical(unsigned)), input.privateKey).toString("base64");
  return { ...unsigned, signature };
}

export function verifyAgentIdentity(
  identity: AgentIdentity,
  trustedPublicKey: string,
  expectedAgentId: string,
  now = Date.now(),
): boolean {
  try {
    if (identity.version !== 1 || identity.agentId !== expectedAgentId ||
        identity.publicKey !== trustedPublicKey || identity.keyId !== fingerprint(trustedPublicKey) ||
        identity.issuedAt > now + 30_000 || identity.expiresAt <= now ||
        identity.expiresAt <= identity.issuedAt) return false;
    const { signature, ...unsigned } = identity;
    return cryptoVerify(null, Buffer.from(canonical(unsigned)), publicKeyObject(trustedPublicKey),
      Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export function proveAgentIdentity(input: {
  identity: AgentIdentity;
  privateKey: string;
  audience: string;
  challenge: string;
  now?: number;
}): AgentIdentityProof {
  if (!input.audience.trim() || !input.challenge.trim()) {
    throw new Error("Identity proof requires an audience and a fresh challenge.");
  }
  const unsigned = {
    version: 1 as const,
    agentId: input.identity.agentId,
    keyId: input.identity.keyId,
    audience: input.audience,
    challenge: input.challenge,
    issuedAt: input.now ?? Date.now(),
  };
  return {
    ...unsigned,
    signature: cryptoSign(null, Buffer.from(canonical(unsigned)), input.privateKey).toString("base64"),
  };
}

export class AgentIdentityChallengeStore {
  private readonly challenges = new Map<string, number>();

  constructor(private readonly maxPending = 10_000) {}

  issue(ttlMs = 60_000, now = Date.now()): string {
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Challenge lifetime must be positive.");
    const challenge = randomBytes(32).toString("base64url");
    this.challenges.set(challenge, now + ttlMs);
    this.prune(now);
    while (this.challenges.size > this.maxPending) {
      const oldest = this.challenges.keys().next().value;
      if (oldest === undefined) break;
      this.challenges.delete(oldest);
    }
    return challenge;
  }

  consume(challenge: string, now = Date.now()): boolean {
    const expiresAt = this.challenges.get(challenge);
    this.challenges.delete(challenge);
    return expiresAt !== undefined && expiresAt > now;
  }

  private prune(now: number): void {
    for (const [challenge, expiresAt] of this.challenges) {
      if (expiresAt <= now) this.challenges.delete(challenge);
    }
  }
}

export function verifyAgentIdentityProof(input: {
  proof: AgentIdentityProof;
  identity: AgentIdentity;
  audience: string;
  challengeStore: AgentIdentityChallengeStore;
  now?: number;
  maxAgeMs?: number;
}): boolean {
  try {
    const { proof, identity } = input;
    const now = input.now ?? Date.now();
    if (proof.version !== 1 || proof.agentId !== identity.agentId ||
        proof.keyId !== identity.keyId || proof.audience !== input.audience ||
        Math.abs(now - proof.issuedAt) > (input.maxAgeMs ?? 60_000)) return false;
    const { signature, ...unsigned } = proof;
    if (!cryptoVerify(null, Buffer.from(canonical(unsigned)), publicKeyObject(identity.publicKey),
      Buffer.from(signature, "base64"))) return false;
    return input.challengeStore.consume(proof.challenge, now);
  } catch {
    return false;
  }
}
