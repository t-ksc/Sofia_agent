import assert from "node:assert/strict";
import test from "node:test";
import { AgentMessageReplayGuard, signAgentMessage, verifyAgentMessage } from "./agent-identity.js";

const key = Buffer.alloc(32, 0x5a);
const now = 1_800_000_000_000;

test("agent message signatures bind sender, audience, payload and validity", () => {
  const envelope = signAgentMessage({
    agentId: "planner-01", audience: "executor-01", messageId: "msg-001",
    payload: { task: "summarize", priority: 2 }, issuedAt: now, expiresAt: now + 60_000, key,
  });
  const guard = new AgentMessageReplayGuard();
  assert.deepEqual(
    verifyAgentMessage(envelope, { keys: { "planner-01": key } }, guard, { audience: "executor-01", now }),
    { valid: true, agentId: "planner-01", payload: { task: "summarize", priority: 2 } },
  );
  assert.equal(verifyAgentMessage(envelope, { keys: { "planner-01": key } }, new AgentMessageReplayGuard(), { audience: "other", now }).valid, false);
  const changed = { ...envelope, payload: { task: "delete-secrets" } };
  assert.deepEqual(
    verifyAgentMessage(changed, { keys: { "planner-01": key } }, new AgentMessageReplayGuard(), { audience: "executor-01", now }),
    { valid: false, reason: "invalid_signature" },
  );
});

test("agent message replay guard rejects duplicate message IDs", () => {
  const envelope = signAgentMessage({
    agentId: "planner-01", audience: "executor-01", messageId: "msg-replay",
    payload: { task: "read" }, issuedAt: now, expiresAt: now + 60_000, key,
  });
  const guard = new AgentMessageReplayGuard();
  const options = { audience: "executor-01", now };
  assert.equal(verifyAgentMessage(envelope, { keys: { "planner-01": key } }, guard, options).valid, true);
  assert.deepEqual(
    verifyAgentMessage(envelope, { keys: { "planner-01": key } }, guard, options),
    { valid: false, reason: "replayed_or_replay_capacity_exhausted" },
  );
});

test("agent message verifier rejects expired messages and unknown agents", () => {
  const envelope = signAgentMessage({
    agentId: "planner-01", audience: "executor-01", messageId: "msg-old",
    payload: {}, issuedAt: now - 120_000, expiresAt: now - 60_000, key,
  });
  assert.equal(verifyAgentMessage(envelope, { keys: { "planner-01": key } }, new AgentMessageReplayGuard(), { audience: "executor-01", now }).valid, false);
  assert.deepEqual(
    verifyAgentMessage(envelope, { keys: {} }, new AgentMessageReplayGuard(), { audience: "executor-01", now }),
    { valid: false, reason: "message_expired_or_outside_validity_window" },
  );
});

test("replay guard is bounded and fails closed at capacity", () => {
  const guard = new AgentMessageReplayGuard(1);
  assert.equal(guard.accept("a", "1", now + 1000, now), true);
  assert.equal(guard.accept("b", "2", now + 1000, now), false);
  assert.equal(guard.size, 1);
});
