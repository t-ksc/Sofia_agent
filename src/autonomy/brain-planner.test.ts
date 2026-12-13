import { test } from "node:test";
import assert from "node:assert/strict";
import { createSofiaAutonomyPlanner } from "./brain-planner.js";
import type { BrainReasoner } from "../brain/types.js";
import type { ImprovementTask, RepositorySnapshot } from "./autonomous-development-coordinator.js";

const task: ImprovementTask = {
  id: "issue-42",
  title: "Fix repository check",
  description: "Resolve a failing check.",
  risk: "medium",
  acceptanceCriteria: ["typecheck passes"],
  allowedPaths: ["src/feature"],
  budget: { maxFiles: 2, maxRepairAttempts: 1 },
};
const snapshot: RepositorySnapshot = {
  repository: "owner/sofia",
  baseBranch: "main",
  baseSha: "a".repeat(40),
  openPullRequestTitles: [],
  failingChecks: [{ name: "typecheck" }],
  issues: [],
};

test("Sofia Brain reasoner creates a bounded repository plan", async () => {
  let request = "";
  let contextLimit = 0;
  let outputLimit = 0;
  const reasoner: BrainReasoner = {
    async prepare(input, options) {
      request = input;
      contextLimit = options.maxContextTokens;
      return {
        inputTokens: 100,
        async invoke(args) {
          outputLimit = args.maxOutputTokens;
          args.signal.throwIfAborted();
          return {
            value: { steps: ["Inspect the failing typecheck", "Fix the affected implementation", "Run typecheck"], rollback: "Revert the isolated branch" },
            usage: { inputTokens: 100, outputTokens: 80 },
          };
        },
      };
    },
  };
  const plan = await createSofiaAutonomyPlanner({ reasoner })(task, snapshot);
  assert.equal(plan.id, task.id);
  assert.equal(plan.steps.length, 3);
  assert.equal(plan.rollback, "Revert the isolated branch");
  assert.match(request, /src\/feature/);
  assert.match(request, /typecheck/);
  assert.equal(contextLimit, 4_000);
  assert.equal(outputLimit, 1_200);
});

test("planner accepts fenced JSON but rejects malformed or oversized plans", async () => {
  const makeReasoner = (value: unknown): BrainReasoner => ({
    async prepare() {
      return {
        inputTokens: 10,
        async invoke() { return { value, usage: { inputTokens: 10, outputTokens: 10 } }; },
      };
    },
  });
  const plan = await createSofiaAutonomyPlanner({
    reasoner: makeReasoner(["```json", JSON.stringify({ steps: ["Inspect"], rollback: "Revert" }), "```"].join("\n")),
  })(task, snapshot);
  assert.deepEqual(plan.steps, ["Inspect"]);
  await assert.rejects(
    () => createSofiaAutonomyPlanner({ reasoner: makeReasoner({ steps: [], rollback: "Revert" }) })(task, snapshot),
    /invalid steps array/,
  );
});

test("planner respects cancellation before invoking the model", async () => {
  let invoked = false;
  const reasoner: BrainReasoner = {
    async prepare() {
      invoked = true;
      throw new Error("should not be called");
    },
  };
  const controller = new AbortController();
  controller.abort(new Error("cancelled"));
  await assert.rejects(() => createSofiaAutonomyPlanner({ reasoner })(task, snapshot, controller.signal));
  assert.equal(invoked, false);
});
