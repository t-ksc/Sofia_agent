import assert from "node:assert/strict";
import test from "node:test";
import { loadComputerUseConfig } from "./config.js";
import { MemoryComputerSurface } from "./memory-surface.js";
import { ComputerOwnerGate } from "./owner.js";
import { ScriptedComputerPlanner } from "./planner.js";
import { LiveComputerRuntime } from "./runtime.js";
import { diagnoseComputerFailure, LiveComputerSession } from "./session.js";
import type { ComputerObservation } from "./types.js";

function testConfig() {
  return {
    ...loadComputerUseConfig({ SOFIA_LIVE_CU: "true", SOFIA_CU_SPEED: "normal", PORT: "3000" }),
    maxSteps: 8,
    publicBaseUrl: "http://127.0.0.1:3000",
  };
}

test("steering is injected into the next planner call without restarting the session", async () => {
  const surface = new MemoryComputerSurface();
  const seen: string[][] = [];
  const session = new LiveComputerSession({
    principalId: "discord:owner",
    channelKey: "discord:1",
    task: "open the fixture",
    mode: "act",
    surface,
    planner: new ScriptedComputerPlanner(async (input) => {
      seen.push([...input.steering]);
      if (seen.length === 1) {
        session.steer("instead click the settings button");
        return { actions: [{ type: "click", x: 3, y: 3 }] };
      }
      return { actions: [], done: true, say: "steered" };
    }),
    config: testConfig(),
    owners: new ComputerOwnerGate(["discord:owner"]),
  });
  session.start();
  const info = await session.waitUntilSettled();
  assert.equal(info.status, "completed");
  assert.equal(seen.length >= 2, true);
  assert.deepEqual(seen[1], ["instead click the settings button"]);
  assert.equal(surface.state.clicks.length, 1);
});

test("planner failure triggers one bounded replan with explicit format recovery", async () => {
  const surface = new MemoryComputerSurface();
  const steering: string[][] = [];
  let calls = 0;
  const session = new LiveComputerSession({
    principalId: "discord:owner",
    channelKey: "discord:planner-recovery",
    task: "inspect this page",
    mode: "act",
    surface,
    planner: {
      async plan(input) {
        calls += 1;
        steering.push([...input.steering]);
        if (calls === 1) throw new Error("Model did not return valid JSON schema.");
        return { actions: [], done: true, say: "recovered" };
      },
    },
    config: testConfig(),
    owners: new ComputerOwnerGate(["discord:owner"]),
  });
  session.start();
  const info = await session.waitUntilSettled();
  assert.equal(info.status, "completed");
  assert.equal(calls, 2);
  assert.match(steering[1]?.join(" ") ?? "", /invalid_model_output/);
  assert.match(steering[1]?.join(" ") ?? "", /valid JSON action plan/);
  assert.equal(info.recoveryEvents?.length, 1);
  assert.equal(info.recoveryEvents?.[0]?.category, "invalid_model_output");
  assert.equal(info.recoveryEvents?.[0]?.outcome, "replanned");
});

test("failed browser action causes fresh evidence-driven planning instead of blind replay", async () => {
  const surface = new MemoryComputerSurface();
  const steering: string[][] = [];
  let calls = 0;
  const originalExecute = surface.execute.bind(surface);
  surface.execute = async (action) => {
    if (action.type === "click" && calls === 0) {
      calls += 1;
      throw new Error("No element found for selector #old-button");
    }
    return originalExecute(action);
  };
  const session = new LiveComputerSession({
    principalId: "discord:owner",
    channelKey: "discord:action-recovery",
    task: "click the continue button",
    mode: "act",
    surface,
    planner: {
      async plan(input) {
        steering.push([...input.steering]);
        if (steering.length === 1) return { actions: [{ type: "click", selector: "#old-button" }] };
        return { actions: [], done: true, say: "recovered after re-observation" };
      },
    },
    config: testConfig(),
    owners: new ComputerOwnerGate(["discord:owner"]),
  });
  session.start();
  const info = await session.waitUntilSettled();
  assert.equal(info.status, "completed");
  assert.equal(steering.length, 2);
  assert.match(steering[1]?.join(" ") ?? "", /selector_mismatch/);
  assert.match(steering[1]?.join(" ") ?? "", /Never replay the failed action without new evidence/);
  assert.equal(calls, 1);
  assert.equal(info.recoveryEvents?.length, 1);
  assert.equal(info.recoveryEvents?.[0]?.category, "selector_mismatch");
  assert.equal(info.recoveryEvents?.[0]?.strategy, "refresh_dom_and_resolve_semantic_target");
});

test("a new owner task on an active channel steers instead of creating a second session", async () => {
  const surfaces: MemoryComputerSurface[] = [];
  const runtime = new LiveComputerRuntime({
    config: testConfig(),
    owners: new ComputerOwnerGate(["discord:owner"]),
    surfaceFactory: () => {
      const surface = new MemoryComputerSurface();
      surfaces.push(surface);
      return surface;
    },
    planner: new ScriptedComputerPlanner([
      { actions: [{ type: "wait", ms: 20 }] },
      { actions: [], done: true, say: "done" },
    ]),
  });
  const first = await runtime.startSession({
    principalId: "discord:owner",
    channelKey: "discord:chan",
    task: "first task",
    mode: "act",
  });
  const second = await runtime.startSession({
    principalId: "discord:owner",
    channelKey: "discord:chan",
    task: "change course now",
    mode: "act",
  });
  assert.equal(first.id, second.id);
  assert.equal(surfaces.length, 1);
  await first.waitUntilSettled();
});

test("live computer use starts the first obvious navigation step before later planning", async () => {
  const surface = new MemoryComputerSurface();
  let planned = false;
  const session = new LiveComputerSession({
    principalId: "discord:owner",
    channelKey: "discord:1",
    task: "open https://example.test/docs and summarize",
    mode: "act",
    surface,
    planner: new ScriptedComputerPlanner(() => {
      planned = true;
      assert.equal(surface.state.url, "https://example.test/docs");
      return { actions: [], done: true, say: "opened" };
    }),
    config: testConfig(),
    owners: new ComputerOwnerGate(["discord:owner"]),
  });
  session.start();
  await session.waitUntilSettled();
  assert.equal(planned, true);
  assert.equal(surface.state.url, "https://example.test/docs");
});


test("CAPTCHA pauses automation but permits owner takeover and resume after manual verification", async () => {
  const surface = new MemoryComputerSurface();
  surface.state.title = "Security check";
  surface.state.tree = "CAPTCHA verify you are human";
  let signalTakeover!: () => void;
  const takeover = new Promise<void>((resolve) => { signalTakeover = resolve; });
  const session = new LiveComputerSession({
    principalId: "discord:owner",
    channelKey: "discord:captcha",
    task: "continue after verification",
    mode: "act",
    surface,
    planner: new ScriptedComputerPlanner({ actions: [], done: true, say: "continued" }),
    config: testConfig(),
    owners: new ComputerOwnerGate(["discord:owner"]),
    onStatus: (current) => {
      if (current.status === "takeover") signalTakeover();
    },
  });
  session.start();
  await takeover;
  assert.equal(session.info().status, "takeover");
  await session.injectInput({ type: "click", x: 10, y: 10 });
  session.steer("I completed the human verification; continue.");
  const info = await session.waitUntilSettled();
  assert.equal(info.status, "completed");
  assert.equal(surface.state.clicks.length, 1);
});


test("computer failure diagnosis selects distinct recovery strategies", () => {
  const observation: ComputerObservation = { title: "Example", tree: "button Continue", treeDelta: "", frameChanged: false };
  const cases = [
    ["No element found for selector #submit", { type: "click", selector: "#submit" } as const, "selector_mismatch", "refresh_dom_and_resolve_semantic_target"],
    ["Navigation interrupted: document replaced", { type: "click", x: 10, y: 20 } as const, "page_changed", "wait_for_stable_page_and_reobserve"],
    ["Provider returned 503 service unavailable", { type: "wait" } as const, "provider_outage", "backoff_and_switch_provider_or_model"],
    ["Unknown tool transport protocol", { type: "click", x: 10, y: 20 } as const, "tool_failure", "switch_tool_or_reinitialize_surface"],
    ["Verification failed: wrong result", { type: "click", x: 10, y: 20 } as const, "goal_mismatch", "compare_observed_state_with_acceptance_goal"],
  ] as const;
  for (const [detail, action, category, strategy] of cases) {
    const diagnosis = diagnoseComputerFailure(detail, action, observation, "complete the requested task");
    assert.equal(diagnosis.category, category);
    assert.equal(diagnosis.strategy, strategy);
    assert.ok(diagnosis.instruction.length > 20);
  }
});


test("computer task completion requires a fresh goal-level verification", async () => {
  const surface = new MemoryComputerSurface();
  const steering: string[][] = [];
  let calls = 0;
  const session = new LiveComputerSession({
    principalId: "discord:owner",
    channelKey: "discord:goal-verification",
    task: "click Continue and confirm the next state",
    mode: "act",
    surface,
    planner: {
      async plan(input) {
        calls += 1;
        steering.push([...input.steering]);
        if (calls === 1) return { actions: [{ type: "click", x: 20, y: 20 }], done: true, say: "clicked" };
        return { actions: [], done: true, say: "goal confirmed" };
      },
    },
    config: testConfig(),
    owners: new ComputerOwnerGate(["discord:owner"]),
  });
  session.start();
  const info = await session.waitUntilSettled();
  assert.equal(info.status, "completed");
  assert.equal(calls, 2);
  assert.match(steering[1]?.join(" ") ?? "", /GOAL VERIFICATION REQUIRED/);
  assert.equal(info.recoveryEvents?.at(-1)?.category, "goal_verification");
  assert.equal(info.recoveryEvents?.at(-1)?.outcome, "verified");
});
