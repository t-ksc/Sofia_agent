import { test } from "node:test";
import assert from "node:assert/strict";
import { AutonomousDevelopmentRuntime } from "./autonomous-development-runtime.js";
import type { AutonomousDevelopmentAdapters } from "./autonomous-development-coordinator.js";

test("runtime starts continuous cycles and stops gracefully", async () => {
  let outcomes = 0;
  let firstOutcome!: () => void;
  const observed = new Promise<void>(resolve => { firstOutcome = resolve; });
  const adapters: AutonomousDevelopmentAdapters = {
    observe: async () => ({
      repository: "owner/repo",
      baseBranch: "main",
      baseSha: "a".repeat(40),
      openPullRequestTitles: [],
      failingChecks: [],
      issues: [],
    }),
    chooseTask: async () => null,
    plan: async task => ({ ...task, steps: [], rollback: "revert" }),
    implement: async () => ({ branch: "test", baseSha: "a".repeat(40), changedPaths: [], diffStat: "" }),
    verify: async () => ({ passed: true, checks: [{ name: "test", exitCode: 0, summary: "ok" }], evidenceIds: ["evidence"] }),
    repair: async (_plan, change) => change,
    publishDraft: async () => ({ url: "https://example.invalid/pr/1", number: 1, draft: true }),
    recordOutcome: async () => { outcomes += 1; firstOutcome(); },
  };
  const runtime = new AutonomousDevelopmentRuntime({
    adapters,
    policy: { enabled: true, requireDraftPullRequest: true, allowMerge: false, allowProductionDeploy: false },
    runner: { pauseMs: 20 },
  });

  const completion = runtime.start();
  assert.equal(runtime.active, true);
  await observed;
  await runtime.stop();
  await completion;
  assert.equal(runtime.active, false);
  assert.ok(outcomes >= 1);
});

test("runtime rejects duplicate start", async () => {
  const adapters: AutonomousDevelopmentAdapters = {
    observe: async () => ({
      repository: "owner/repo", baseBranch: "main", baseSha: "a".repeat(40),
      openPullRequestTitles: [], failingChecks: [], issues: [],
    }),
    chooseTask: async () => null,
    plan: async task => ({ ...task, steps: [], rollback: "revert" }),
    implement: async () => ({ branch: "test", baseSha: "a".repeat(40), changedPaths: [], diffStat: "" }),
    verify: async () => ({ passed: true, checks: [{ name: "test", exitCode: 0, summary: "ok" }], evidenceIds: ["evidence"] }),
    repair: async (_plan, change) => change,
    publishDraft: async () => ({ url: "https://example.invalid/pr/1", number: 1, draft: true }),
    recordOutcome: async () => undefined,
  };
  const runtime = new AutonomousDevelopmentRuntime({
    adapters,
    policy: { enabled: true, requireDraftPullRequest: true, allowMerge: false, allowProductionDeploy: false },\n    runner: { pauseMs: 50 },
  });
  const first = runtime.start();
  assert.throws(() => runtime.start(), /already started/);
  await first;
  assert.equal(runtime.active, false);
});
