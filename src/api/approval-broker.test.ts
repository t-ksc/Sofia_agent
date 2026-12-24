import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalBroker } from "./approval-broker.js";
import { createSofiaApi } from "./server.js";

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


test("approval API only exposes and accepts decisions from the owning API key", async () => {
  const broker = new ApprovalBroker();
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "ok" }) },
    router: { select: () => ({ id: "test", capabilities: ["fast"], costWeight: 1, latencyWeight: 1, qualityWeight: 1, healthy: true }), markUnhealthy: () => undefined },
    reviewer: { review: async () => ({ approved: true, reason: "ok" }) },
    approvalBroker: broker,
  }, {
    apiKeys: {
      "owner-key": ["approval:read", "approval:manage"],
      "other-key": ["approval:read", "approval:manage"],
    },
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const pendingPromise = broker.handler(request);
  try {
    const ownerList = await fetch(base + "/v1/approvals", { headers: { authorization: "Bearer owner-key" } });
    assert.equal(ownerList.status, 200);
    const payload = await ownerList.json() as { approvals: Array<{ id: string; actionHash: string }> };
    assert.equal(payload.approvals.length, 1);
    const pending = payload.approvals[0]!;
    const otherList = await fetch(base + "/v1/approvals", { headers: { authorization: "Bearer other-key" } });
    assert.deepEqual((await otherList.json() as { approvals: unknown[] }).approvals, []);
    const wrongOwner = await fetch(base + "/v1/approvals/" + pending.id + "/decision", {
      method: "POST",
      headers: { authorization: "Bearer other-key", "content-type": "application/json" },
      body: JSON.stringify({ actionHash: pending.actionHash, approved: true }),
    });
    assert.equal(wrongOwner.status, 409);
    const decided = await fetch(base + "/v1/approvals/" + pending.id + "/decision", {
      method: "POST",
      headers: { authorization: "Bearer owner-key", "content-type": "application/json" },
      body: JSON.stringify({ actionHash: pending.actionHash, approved: true }),
    });
    assert.equal(decided.status, 200);
    assert.equal(await pendingPromise, true);
  } finally {
    broker.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
