import { test } from "node:test";
import assert from "node:assert/strict";
import { AutonomousDevelopmentCoordinator, type AutonomousDevelopmentAdapters } from "./autonomous-development-coordinator.js";

const policy = {
  requireDraftPullRequest: true as const, allowMerge: false as const, allowProductionDeploy: false as const,
};
const snapshot = {
  repository: "owner/repo", baseBranch: "main", baseSha: "a".repeat(40),
  openPullRequestTitles: [], failingChecks: [], issues: [],
};
function adapters(overrides: Partial<AutonomousDevelopmentAdapters> = {}): AutonomousDevelopmentAdapters {
  return {
    observe: async () => snapshot,
    chooseTask: async () => ({
      id: "task-1", title: "Improve test", description: "A bounded task", risk: "low",
      allowedPaths: ["src/feature"], acceptanceCriteria: ["tests pass"],
      budget: { maxFiles: 2, maxRepairAttempts: 1 },
    }),
    plan: async task => ({ ...task, steps: ["implement"], rollback: "revert branch" }),
    implement: async (_plan, snap) => ({ branch: "autonomy/task-1", baseSha: snap.baseSha, changedPaths: ["src/feature/index.ts"], diffStat: "1 file changed" }),
    verify: async () => ({ passed: true, checks: [{ name: "test", exitCode: 0, summary: "passed" }], evidenceIds: ["host-evidence-1"] }),
    repair: async (_plan, change) => change,
    publishDraft: async () => ({ url: "https://github.com/owner/repo/pull/1", number: 1, draft: true }),
    recordOutcome: async () => undefined,
    ...overrides,
  };
}

test("disabled coordinator performs no repository operations", async () => {
  let observed = false;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({ observe: async () => { observed = true; return snapshot; } }), { ...policy, enabled: false });
  const result = await coordinator.runOnce();
  assert.equal(result.status, "blocked");
  assert.equal(observed, false);
});

test("verified bounded change publishes a draft PR and records completion", async () => {
  let recorded: string | undefined;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({ recordOutcome: async input => { recorded = input.status; } }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "completed");
  assert.equal(result.pullRequest?.draft, true);
  assert.equal(recorded, "completed");
});

test("failed verification triggers repair until checks pass", async () => {
  let published = false;
  let verificationCount = 0;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({
    verify: async () => {
      verificationCount += 1;
      return verificationCount === 1
        ? { passed: false, checks: [{ name: "test", exitCode: 1, summary: "failed" }], evidenceIds: ["evidence-1"] }
        : { passed: true, checks: [{ name: "test", exitCode: 0, summary: "passed" }], evidenceIds: ["evidence-2"] };
    },
    repair: async (_plan, change) => change,
    publishDraft: async () => { published = true; return { url: "https://github.com/owner/repo/pull/1", number: 1, draft: true }; },
  }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "completed");
  assert.equal(verificationCount, 2);
  assert.equal(published, true);
});



test("verification failure stops after the configured repair budget", async () => {
  let repairs = 0;
  let published = false;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({
    verify: async () => ({ passed: false, checks: [{ name: "test", exitCode: 1, summary: "still failing" }], evidenceIds: ["failure"] }),
    repair: async (_plan, change) => { repairs += 1; return change; },
    publishDraft: async () => { published = true; return { url: "https://github.com/owner/repo/pull/2", number: 2, draft: true }; },
  }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "blocked");
  assert.equal(repairs, 1);
  assert.equal(published, false);
  assert.match(result.reason ?? "", /repair budget/);
});

test("coordinator blocks changes outside the task path allowlist", async () => {
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({
    implement: async (_plan, snap) => ({ branch: "autonomy/task-1", baseSha: snap.baseSha, changedPaths: ["src/security/policy.ts"], diffStat: "1 file changed" }),
  }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "blocked");
  assert.match(result.reason ?? "", /outside the task allowlist/);
});
