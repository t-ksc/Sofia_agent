import { test } from "node:test";
import assert from "node:assert/strict";
import { AutonomousDevelopmentCoordinator, type AutonomousDevelopmentAdapters } from "./autonomous-development-coordinator.js";

const policy = {
  enabled: true, maxRepairAttempts: 1, maxFilesChanged: 4, allowedRisk: "medium" as const,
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
      budget: { maxFiles: 2, maxRepairAttempts: 1, timeoutMs: 30_000 },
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

test("failed verification blocks PR publication", async () => {
  let published = false;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({
    verify: async () => ({ passed: false, checks: [{ name: "test", exitCode: 1, summary: "failed" }], evidenceIds: ["host-evidence-1"] }),
    publishDraft: async () => { published = true; return { url: "https://github.com/owner/repo/pull/1", number: 1, draft: true }; },
  }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "blocked");
  assert.equal(published, false);
});

test("path escape is rejected before implementation", async () => {
  let implemented = false;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({
    chooseTask: async () => ({
      id: "task-escape", title: "Unsafe", description: "Unsafe", risk: "low",
      allowedPaths: ["../outside"], acceptanceCriteria: ["pass"],
      budget: { maxFiles: 1, maxRepairAttempts: 0, timeoutMs: 1000 },
    }),
    implement: async (_plan, snap) => { implemented = true; return { branch: "x", baseSha: snap.baseSha, changedPaths: [], diffStat: "" }; },
  }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "blocked");
  assert.equal(implemented, false);
});

test("invalid task budget is blocked before planning", async () => {
  let planned = false;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({
    chooseTask: async () => ({
      id: "bad-budget", title: "Bad budget", description: "invalid", risk: "low",
      allowedPaths: ["src/feature"], acceptanceCriteria: ["tests pass"],
      budget: { maxFiles: 0, maxRepairAttempts: 1, timeoutMs: 1000 },
    }),
    plan: async task => { planned = true; return { ...task, steps: [], rollback: "revert" }; },
  }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "blocked");
  assert.equal(planned, false);
});

test("duplicate changed paths are blocked", async () => {
  let published = false;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({
    implement: async (_plan, snap) => ({
      branch: "autonomy/task-1", baseSha: snap.baseSha,
      changedPaths: ["src/feature/index.ts", "src/feature/index.ts"], diffStat: "duplicate",
    }),
    publishDraft: async () => { published = true; return { url: "https://github.com/owner/repo/pull/1", number: 1, draft: true }; },
  }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "blocked");
  assert.equal(published, false);
});

test("verification exceeding task timeout blocks draft publication", async () => {
  let published = false;
  const coordinator = new AutonomousDevelopmentCoordinator(adapters({
    chooseTask: async () => ({
      id: "timeout-task", title: "Timeout", description: "bounded", risk: "low",
      allowedPaths: ["src/feature"], acceptanceCriteria: ["tests pass"],
      budget: { maxFiles: 2, maxRepairAttempts: 0, timeoutMs: 5 },
    }),
    verify: async () => new Promise(resolve => setTimeout(() => resolve({
      passed: true, checks: [{ name: "test", exitCode: 0, summary: "passed" }], evidenceIds: ["late-evidence"],
    }), 25)),
    publishDraft: async () => { published = true; return { url: "https://github.com/owner/repo/pull/1", number: 1, draft: true }; },
  }), policy);
  const result = await coordinator.runOnce();
  assert.equal(result.status, "failed");
  assert.match(result.reason ?? "", /Verification exceeded task timeout/);
  assert.equal(published, false);
});
