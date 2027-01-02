import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentIdentityChallengeStore,
  createAgentIdentity,
  generateAgentIdentityKeyPair,
  proveAgentIdentity,
  verifyAgentIdentity,
  verifyAgentIdentityProof,
} from "./agent-identity.js";

test("Sofia identity is signed and can be verified only against its pinned public key", () => {
  const keys = generateAgentIdentityKeyPair();
  const identity = createAgentIdentity({ agentId: "sofia:production", ...keys, now: 1_000 });
  assert.equal(verifyAgentIdentity(identity, keys.publicKey, "sofia:production", 2_000), true);
  assert.equal(verifyAgentIdentity(identity, keys.publicKey, "sofia:staging", 2_000), false);
  const tampered = { ...identity, agentId: "other-agent" };
  assert.equal(verifyAgentIdentity(tampered, keys.publicKey, "other-agent", 2_000), false);
  const other = generateAgentIdentityKeyPair();
  assert.equal(verifyAgentIdentity(identity, other.publicKey, "sofia:production", 2_000), false);
});

test("identity challenge proof is audience-bound, time-bound, and one-time", () => {
  const keys = generateAgentIdentityKeyPair();
  const identity = createAgentIdentity({ agentId: "sofia:production", ...keys, now: 1_000 });
  const challenges = new AgentIdentityChallengeStore();
  const challenge = challenges.issue(10_000, 2_000);
  const proof = proveAgentIdentity({
    identity, privateKey: keys.privateKey, audience: "railway:sofia-api", challenge, now: 2_100,
  });
  assert.equal(verifyAgentIdentityProof({
    proof, identity, audience: "railway:sofia-api", challengeStore: challenges, now: 2_200,
  }), true);
  assert.equal(verifyAgentIdentityProof({
    proof, identity, audience: "railway:sofia-api", challengeStore: challenges, now: 2_200,
  }), false);
});

test("identity proof cannot be replayed for another audience", () => {
  const keys = generateAgentIdentityKeyPair();
  const identity = createAgentIdentity({ agentId: "sofia:production", ...keys });
  const challenges = new AgentIdentityChallengeStore();
  const challenge = challenges.issue();
  const proof = proveAgentIdentity({
    identity, privateKey: keys.privateKey, audience: "service-a", challenge,
  });
  assert.equal(verifyAgentIdentityProof({
    proof, identity, audience: "service-b", challengeStore: challenges,
  }), false);
});
