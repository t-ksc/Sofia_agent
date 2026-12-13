import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitHubAutonomousDevelopmentHost } from "./github-execution-host.js";
import type { ImprovementTask, DevelopmentPlan, RepositorySnapshot, RepositoryChange } from "./autonomous-development-coordinator.js";

const callbacks = {
  plan: async (task: ImprovementTask, _snapshot: RepositorySnapshot): Promise<DevelopmentPlan> => ({ ...task, steps: ["inspect"], rollback: "revert" }),
  implement: async (_plan: DevelopmentPlan, snapshot: RepositorySnapshot): Promise<RepositoryChange> => ({ branch: "sofia/change", baseSha: snapshot.baseSha, changedPaths: ["src/change.ts"], diffStat: "1 file changed" }),
  verify: async () => ({ passed: true, checks: [{ name: "test", exitCode: 0, summary: "passed" }], evidenceIds: ["test-run"] }),
  repair: async (_plan: DevelopmentPlan, change: RepositoryChange) => change,
  recordOutcome: async () => undefined,
};

test("GitHub execution host composes adapters and exposes explicit lifecycle", async () => {
  const host = createGitHubAutonomousDevelopmentHost({
    github: {
      repository: "acme/sofia",
      token: "test-token",
      fetch: async () => new Response("{}", { status: 200 }),
      ...callbacks,
    },
    policy: { enabled: true, requireDraftPullRequest: true, allowMerge: false, allowProductionDeploy: false },
  });
  assert.equal(host.active, false);
  assert.equal(typeof host.runOnce, "function");
  assert.equal(typeof host.start, "function");
  assert.equal(typeof host.stop, "function");
});

test("GitHub execution host refuses merge or production deployment policy", () => {
  assert.throws(() => createGitHubAutonomousDevelopmentHost({
    github: {
      repository: "acme/sofia",
      token: "test-token",
      fetch: async () => new Response("{}", { status: 200 }),
      ...callbacks,
    },
    policy: { enabled: true, requireDraftPullRequest: true, allowMerge: true, allowProductionDeploy: false },
  }), /only supports verified draft PRs/);
});
