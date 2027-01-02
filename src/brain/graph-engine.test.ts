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


test("persists an in-flight marker before side effects and blocks uncertain resume", async () => {
  const events: string[] = [];
  const result = await executeGraph({
    nodes: [{ id: "write", dependencies: [] }],
    signal: new AbortController().signal,
    beforeExecute: async (node, inFlight, completed) => {
      events.push("intent:" + node.id + ":" + inFlight.has(node.id) + ":" + completed.size);
    },
    execute: async (node) => { events.push("run:" + node.id); },
    checkpoint: async (node, completed, inFlight) => {
      events.push("saved:" + node.id + ":" + completed.has(node.id) + ":" + inFlight.size);
    },
  });
  assert.deepEqual(events, ["intent:write:true:0", "run:write", "saved:write:true:0"]);
  assert.deepEqual([...result], ["write"]);

  let invoked = false;
  await assert.rejects(executeGraph({
    nodes: [{ id: "write", dependencies: [] }],
    inFlightNodeIds: new Set(["write"]),
    signal: new AbortController().signal,
    execute: async () => { invoked = true; },
  }), /uncertain in-flight outcome.*reconciliation/);
  assert.equal(invoked, false);
});

test("replays an in-flight idempotent node on resume and clears in-flight after a recorded failure", async () => {
  const calls: string[] = [];
  const result = await executeGraph({
    nodes: [{ id: "goto-google", dependencies: [] }],
    inFlightNodeIds: new Set(["goto-google"]),
    signal: new AbortController().signal,
    canReplayInFlight: () => true,
    execute: async (node) => { calls.push(node.id); },
  });
  assert.deepEqual(calls, ["goto-google"]);
  assert.deepEqual([...result], ["goto-google"]);

  const leftover = new Set<string>();
  await assert.rejects(executeGraph({
    nodes: [{ id: "goto-google", dependencies: [] }],
    signal: new AbortController().signal,
    retainInFlightOnFailure: () => false,
    execute: async () => { throw new Error("navigation failed"); },
    checkpoint: async (_node, _completed, inFlight) => { leftover.clear(); for (const id of inFlight) leftover.add(id); },
  }), /navigation failed/);
  assert.equal(leftover.size, 0);
});

test("does not execute a node when its pre-side-effect intent cannot be checkpointed", async () => {
  let invoked = false;
  await assert.rejects(executeGraph({
    nodes: [{ id: "write", dependencies: [] }],
    signal: new AbortController().signal,
    beforeExecute: async () => { throw new Error("durable checkpoint unavailable"); },
    execute: async () => { invoked = true; },
  }), /durable checkpoint unavailable/);
  assert.equal(invoked, false);
});

test("runs independent explicitly safe nodes concurrently and checkpoints each result", async () => {
  const started: string[] = [];
  const finished: string[] = [];
  const events: string[] = [];
  let active = 0;
  let peak = 0;
  const parallelNodes = [
    { id: "read-a", dependencies: [] },
    { id: "read-b", dependencies: [] },
    { id: "write", dependencies: ["read-a", "read-b"] },
  ];
  const result = await executeGraph({
    nodes: parallelNodes,
    signal: new AbortController().signal,
    canRunInParallel: (node) => node.id.startsWith("read-"),
    maxConcurrency: 2,
    beforeExecute: async (node, inFlight) => {
      events.push("intent:" + node.id + ":" + [...inFlight].sort().join(","));
    },
    execute: async (node) => {
      started.push(node.id);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      finished.push(node.id);
    },
    checkpoint: async (node, completed) => {
      events.push("save:" + node.id + ":" + [...completed].sort().join(","));
    },
  });
  assert.equal(peak, 2);
  assert.deepEqual(new Set(started), new Set(["read-a", "read-b", "write"]));
  assert.deepEqual(finished.slice(0, 2).sort(), ["read-a", "read-b"]);
  assert.deepEqual([...result].sort(), ["read-a", "read-b", "write"]);
  assert.ok(events.indexOf("intent:read-a:read-a,read-b") < events.indexOf("save:read-a:read-a"));
  assert.ok(events.some((event) => event.startsWith("save:read-b:")));
});

test("keeps nodes sequential by default and caps parallel batch size", async () => {
  let active = 0;
  let peak = 0;
  await executeGraph({
    nodes: ["a", "b", "c"].map((id) => ({ id, dependencies: [] })),
    signal: new AbortController().signal,
    execute: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    },
  });
  assert.equal(peak, 1);

  active = 0;
  peak = 0;
  await executeGraph({
    nodes: ["a", "b", "c", "d"].map((id) => ({ id, dependencies: [] })),
    signal: new AbortController().signal,
    canRunInParallel: () => true,
    maxConcurrency: 2,
    execute: async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
    },
  });
  assert.equal(peak, 2);
});
