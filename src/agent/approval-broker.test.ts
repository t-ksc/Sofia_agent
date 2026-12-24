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


test("approval broker validates TTL bounds and enforces per-owner queue limits", async () => {
  assert.throws(() => new ApprovalBroker(999), /between 1000 and 3600000/);
  assert.throws(() => new ApprovalBroker(3_600_001), /between 1000 and 3600000/);

  const broker = new ApprovalBroker(10_000);
  const waiting = Array.from({ length: 32 }, () => broker.handle(request("busy-owner")));
  assert.equal(broker.list("busy-owner").length, 32);
  assert.equal(await broker.handle(request("busy-owner")), false);
  const pending = broker.list("busy-owner");
  for (const item of pending) {
    assert.equal(broker.decide(item.id, "busy-owner", item.actionHash, "deny"), "decided");
  }
  assert.deepEqual(await Promise.all(waiting), Array(32).fill(false));
  assert.equal(broker.list("busy-owner").length, 0);
});

test("expired approvals are removed and cannot be approved", async () => {
  const broker = new ApprovalBroker(1_000);
  const waiting = broker.handle(request("expiry-owner"));
  const [pending] = broker.list("expiry-owner");
  assert.ok(pending);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(await waiting, false);
  assert.equal(broker.list("expiry-owner").length, 0);
  assert.equal(broker.decide(pending.id, "expiry-owner", pending.actionHash, "approve"), "not_found");
});
