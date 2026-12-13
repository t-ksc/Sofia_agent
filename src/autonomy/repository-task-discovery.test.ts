import { test } from "node:test";
import assert from "node:assert/strict";
import { discoverRepositoryImprovementCandidates, chooseRepositoryImprovementTask } from "./repository-task-discovery.js";
import type { RepositorySnapshot } from "./autonomous-development-coordinator.js";

const snapshot: RepositorySnapshot = {
  repository: "owner/repo", baseBranch: "main", baseSha: "a".repeat(40),
  openPullRequestTitles: [],
  failingChecks: [{ name: "typecheck", url: "https://example.test/check" }],
  issues: [{ id: "42", title: "Fix agent loop", labels: ["bug"] }],
};

test("failing checks are prioritized ahead of issues", () => {
  const candidates = discoverRepositoryImprovementCandidates(snapshot);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0]?.source, "failing-check");
  assert.equal(candidates[1]?.source, "issue");
});

test("candidate selection retains observed source details", () => {
  const task = chooseRepositoryImprovementTask(snapshot);
  assert.equal(task?.id, "check-typecheck");
  assert.match(task?.description ?? "", /https:\/\/example.test\/check/);
  assert.ok((task?.acceptanceCriteria.length ?? 0) > 0);
});

test("empty observation yields no task", () => {
  const task = chooseRepositoryImprovementTask({ ...snapshot, failingChecks: [], issues: [] });
  assert.equal(task, null);
});

test("blank and duplicate issue candidates are skipped", () => {
  const candidates = discoverRepositoryImprovementCandidates({
    ...snapshot,
    failingChecks: [],
    openPullRequestTitles: ["Address repository issue: Fix agent loop"],
    issues: [{ id: "42", title: "Fix agent loop", labels: [] }, { id: " ", title: " ", labels: [] }],
  });
  assert.deepEqual(candidates, []);
});
