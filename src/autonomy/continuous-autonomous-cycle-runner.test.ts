import { test } from "node:test";
import assert from "node:assert/strict";
import { ContinuousAutonomousCycleRunner } from "./continuous-autonomous-cycle-runner.js";
import type { AutonomousCycleResult } from "./autonomous-development-coordinator.js";

const result: AutonomousCycleResult = { cycleId: "cycle", status: "blocked", reason: "No eligible task." };

test("runner continues cycles until the host aborts", async () => {
  const controller = new AbortController();
  let count = 0;
  const runner = new ContinuousAutonomousCycleRunner({
    runOnce: async signal => {
      count += 1;
      if (count === 3) controller.abort();
      assert.equal(signal, controller.signal);
      return result;
    },
  });
  await runner.run(controller.signal);
  assert.equal(count, 3);
});

test("observer errors do not stop continuous execution", async () => {
  const controller = new AbortController();
  let count = 0;
  const runner = new ContinuousAutonomousCycleRunner(
    { runOnce: async () => { count += 1; if (count === 2) controller.abort(); return result; } },
    { onCycle: () => { throw new Error("observer failure"); } },
  );
  await runner.run(controller.signal);
  assert.equal(count, 2);
});

test("runner rejects concurrent activation", async () => {
  const controller = new AbortController();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const runner = new ContinuousAutonomousCycleRunner({ runOnce: async () => { await blocked; return result; } });
  const first = runner.run(controller.signal);
  await assert.rejects(runner.run(controller.signal), /already active/);
  controller.abort();
  release();
  await first;
});

test("invalid pause is rejected", async () => {
  const runner = new ContinuousAutonomousCycleRunner({ runOnce: async () => result }, { pauseMs: -1 });
  await assert.rejects(runner.run(new AbortController().signal), /pauseMs/);
});
