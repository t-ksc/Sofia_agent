import test from "node:test";
import assert from "node:assert/strict";
import { executeGraph, orderGraph } from "./graph-engine.js";

type Node = { id: string; dependencies: string[] };
const nodes: Node[] = [
  { id: "verify", dependencies: ["edit"] },
  { id: "inspect", dependencies: [] },
  { id: "edit", dependencies: ["inspect"] },
];

test("orders a DAG deterministically and executes dependencies first", async () => {
  assert.deepEqual(orderGraph(nodes).map((node) => node.id), ["inspect", "edit", "verify"]);
  const events: string[] = [];
  const result = await executeGraph({
    nodes,
    signal: new AbortController().signal,
    execute: async (node) => { events.push("run:" + node.id); },
    checkpoint: async (node) => { events.push("save:" + node.id); },
  });
  assert.deepEqual(events, ["run:inspect", "save:inspect", "run:edit", "save:edit", "run:verify", "save:verify"]);
  assert.deepEqual([...result], ["inspect", "edit", "verify"]);
});

test("rejects unknown dependencies, duplicate IDs, duplicate edges, and cycles before execution", async () => {
  assert.throws(() => orderGraph([{ id: "a", dependencies: ["missing"] }]), /does not exist/);
  assert.throws(() => orderGraph([{ id: "a", dependencies: [] }, { id: "a", dependencies: [] }]), /duplicate node/);
  assert.throws(() => orderGraph([{ id: "a", dependencies: ["a", "a"] }]), /duplicate dependencies/);
  assert.throws(() => orderGraph([{ id: "a", dependencies: ["b"] }, { id: "b", dependencies: ["a"] }]), /cycle/);
  let invoked = false;
  await assert.rejects(executeGraph({
    nodes: [{ id: "a", dependencies: ["missing"] }],
    signal: new AbortController().signal,
    execute: async () => { invoked = true; },
  }));
  assert.equal(invoked, false);
});

test("skips checkpointed nodes and rejects a completed node absent from the graph", async () => {
  const calls: string[] = [];
  const result = await executeGraph({
    nodes,
    completedNodeIds: new Set(["inspect"]),
    signal: new AbortController().signal,
    execute: async (node) => { calls.push(node.id); },
  });
  assert.deepEqual(calls, ["edit", "verify"]);
  assert.deepEqual([...result], ["inspect", "edit", "verify"]);
  await assert.rejects(executeGraph({
    nodes,
    completedNodeIds: new Set(["removed-node"]),
    signal: new AbortController().signal,
    execute: async () => {},
  }), /not present/);
  await assert.rejects(executeGraph({
    nodes,
    completedNodeIds: new Set(["edit"]),
    signal: new AbortController().signal,
    execute: async () => {},
  }), /incomplete dependency/);
});

test("checkpoints a completed side effect before honoring cancellation", async () => {
  const controller = new AbortController();
  const saved: string[] = [];
  await assert.rejects(executeGraph({
    nodes: [{ id: "write", dependencies: [] }, { id: "test", dependencies: ["write"] }],
    signal: controller.signal,
    execute: async () => { controller.abort(new Error("cancel after write")); },
    checkpoint: async (node, completed) => {
      saved.push(node.id);
      assert.equal(completed.has(node.id), true);
    },
  }), /cancel after write/);
  assert.deepEqual(saved, ["write"]);
});
