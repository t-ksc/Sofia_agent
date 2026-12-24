import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalBroker } from "./approval-broker.js";

const request = {
  runId: "run-1",
  principalId: "owner-1",
  toolName: "shell.exec",
  input: { command: "npm test" },
  actionHash: "a".repeat(64),
  risk: "high" as const,
};

test("approval decisions require the owning principal and exact action hash", async () => {
  const broker = new ApprovalBroker();
  const pendingPromise = broker.handler(request);
  const [pending] = broker.list("owner-1");
  assert.ok(pending);
  assert.equal(broker.list("other-user").length, 0);
  assert.equal(broker.decide({
    id: pending.id, principalId: "other-user", actionHash: request.actionHash, approved: true,
  }), false);
  assert.equal(broker.decide({
    id: pending.id, principalId: "owner-1", actionHash: "b".repeat(64), approved: true,
  }), false);
  assert.equal(broker.decide({
    id: pending.id, principalId: "owner-1", actionHash: request.actionHash, approved: true,
  }), true);
  assert.equal(await pendingPromise, true);
  assert.equal(broker.decide({
    id: pending.id, principalId: "owner-1", actionHash: request.actionHash, approved: true,
  }), false);
  broker.close();
});

test("approval broker redacts secrets and fails closed on close", async () => {
  const broker = new ApprovalBroker();
  const pendingPromise = broker.handler({
    ...request,
    input: { apiKey: "sk-test-secret", command: "echo safe" },
  });
  const [pending] = broker.list("owner-1");
  assert.ok(pending);
  assert.doesNotMatch(JSON.stringify(pending.input), /sk-test-secret/);
  broker.close();
  assert.equal(await pendingPromise, false);
  assert.equal(broker.list("owner-1").length, 0);
});
