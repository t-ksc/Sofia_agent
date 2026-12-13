import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentDependencies } from "../agent/types.js";
import { createSofiaGitWorkspaceAdapters } from "./sofia-git-workspace-adapter.js";

const snapshot = {
  repository: "acme/sofia",
  baseBranch: "main",
  baseSha: "a".repeat(40),
  openPullRequestTitles: [],
  failingChecks: [],
  issues: [],
};
const plan = {
  id: "issue-21",
  title: "Fix a repository defect",
  description: "Make a small safe change.",
  risk: "low" as const,
  acceptanceCriteria: ["the check passes"],
  allowedPaths: ["src"],
  budget: { maxFiles: 2, maxRepairAttempts: 1 },
  steps: ["Inspect the implementation", "Fix the defect"],
  rollback: "Discard the isolated branch",
};

test("Sofia Brain executes inside a task checkout and leaves verification evidence", async () => {
  let brainTask = "";
  const adapters = createSofiaGitWorkspaceAdapters({
    repository: "acme/sofia",
    token: "test-token",
    createDependencies: () => ({
      brainFactory: () => ({
        async run(input: import("../brain/types.js").BrainRunInput) {
          brainTask = input.task;
          return {
            completed: true,
            state: "completed",
            summary: "Implemented the requested fix.",
            changedFiles: ["src/fix.ts"],
            changedFilesKnown: true,
            verification: [],
            remainingRisks: [],
            usage: { steps: 2, toolCalls: 1, modelCalls: 2, reservedOrUsedTokens: 100, replans: 0 },
          };
        },
      }),
      closeBrowserProfiles: async () => undefined,
    } as unknown as AgentDependencies),
    workspace: {
      execute: async (_file, args) => {
        if (args[0] === "diff" && args.includes("--name-only")) return { stdout: "src/fix.ts\\n", stderr: "", code: 0 };
        if (args[0] === "diff" && args.includes("--cached")) return { stdout: "src/fix.ts\\n", stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      },
    },
  });
  const change = await adapters.implement(plan, snapshot, 0);
  assert.equal(change.branch, "sofia/autonomy/issue-21");
  assert.deepEqual(change.changedPaths, ["src/fix.ts"]);
  assert.match(brainTask, /Fix a repository defect/);
  assert.match(brainTask, /the check passes/);
  assert.equal(adapters.activeWorkspaceCount, 1);

  const evidence = await adapters.verify(plan, change);
  assert.equal(evidence.passed, false);
  assert.equal(evidence.checks[0]?.name, "dependencies");
  assert.match(evidence.checks[0]?.summary ?? "", /SOFIA_SANDBOX_MODE=docker/);
  assert.ok(evidence.evidenceIds.length > 0);

  await adapters.recordOutcome({
    cycleId: "cycle-1",
    taskId: plan.id,
    status: "blocked",
    baseSha: snapshot.baseSha,
    branch: change.branch,
    evidence,
  });
  assert.equal(adapters.activeWorkspaceCount, 0);
  await adapters.closeAll();
});
