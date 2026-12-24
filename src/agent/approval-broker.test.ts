import test from "node:test";
import assert from "node:assert/strict";
import { ApprovalBroker } from "./approval-broker.js";

const request = (principalId = "owner-key", signal?: AbortSignal) => ({
  runId: "run-1",
  principalId,
  toolName: "terminal.run",
  input: { command: "npm", args: ["test"] },
  actionHash: "a".repeat(64),
  risk: "medium" as const,
  ...(signal ? { signal } : {}),
});

test("approval broker exposes only the owner's pending action and requires the exact hash", async () => {
  const broker = new ApprovalBroker(10_000);
  const waiting = broker.handle(request());
  const [pending] = broker.list("owner-key");
  assert.ok(pending);
  assert.equal(broker.list("other-key").length, 0);
  assert.equal(broker.decide(pending.id, "other-key", pending.actionHash, "approve"), "not_found");
  assert.equal(broker.decide(pending.id, "owner-key", "b".repeat(64), "approve"), "hash_mismatch");
  assert.equal(broker.decide(pending.id, "owner-key", pending.actionHash, "approve"), "decided");
  assert.equal(await waiting, true);
  assert.equal(broker.list("owner-key").length, 0);
  assert.equal(broker.decide(pending.id, "owner-key", pending.actionHash, "approve"), "not_found");
});

test("approval denial resolves false and aborting a run fails closed", async () => {
  const broker = new ApprovalBroker(10_000);
  const denied = broker.handle(request());
  const [pending] = broker.list("owner-key");
  assert.ok(pending);
  assert.equal(broker.decide(pending.id, "owner-key", pending.actionHash, "deny"), "decided");
  assert.equal(await denied, false);

  const controller = new AbortController();
  const aborted = broker.handle(request("owner-key", controller.signal));
  assert.equal(broker.list("owner-key").length, 1);
  controller.abort();
  assert.equal(await aborted, false);
  assert.equal(broker.list("owner-key").length, 0);
});

test("approval broker rejects requests without an authenticated principal", async () => {
  const broker = new ApprovalBroker();
  assert.equal(await broker.handle(request(" ")), false);
  assert.equal(broker.list("owner-key").length, 0);
});
