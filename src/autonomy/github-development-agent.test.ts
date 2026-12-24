import assert from "node:assert/strict";
import test from "node:test";
import {
  runGitHubDevelopmentAgent,
  type GitHubDevelopmentAdapters,
  type GitHubDevelopmentEvidence,
} from "./github-development-agent.js";

const evidence = (id: string): GitHubDevelopmentEvidence => ({
  id, source: "host", summary: "verified by GitHub host",
});

function adapters(overrides: Partial<GitHubDevelopmentAdapters> = {}): GitHubDevelopmentAdapters {
  return {
    getIssue: async (issueId) => ({
      id: issueId, title: "Repair flaky workflow", body: "CI fails before test steps",
      url: `https://github.com/example/repo/issues/${issueId}`, state: "open",
    }),
    getWorkflowFailure: async (runId) => ({
      runId, workflow: "CI", conclusion: "failure",
      url: `https://github.com/example/repo/actions/runs/${runId}`,
      failedJobs: [{ name: "ubuntu", conclusion: "failure" }],
    }),
    analyze: async () => ({
      objective: "repair the failing workflow",
      severity: "medium",
      evidence: [evidence("issue-1"), evidence("run-1")],
    }),
    propose: async () => ({
      summary: "Correct the workflow configuration",
      files: [{ path: ".github/workflows/sofia-ci.yml", content: "name: Sofia CI\n" }],
      evidenceIds: ["issue-1", "run-1"],
    }),
    validatePatch: async () => ({ passed: true, evidence: [evidence("validation-1")], detail: "patch policy passed" }),
    createBranch: async () => [evidence("branch-1")],
    applyPatch: async () => [evidence("apply-1")],
    runChecks: async () => ({ passed: true, evidence: [evidence("checks-1")], detail: "typecheck, tests and build passed" }),
    createPullRequest: async () => ({
      url: "https://github.com/example/repo/pull/42", evidence: [evidence("pr-1")],
    }),
    ...overrides,
  };
}

test("GitHub development agent opens a PR only after host checks pass", async () => {
  const result = await runGitHubDevelopmentAgent(
    { issueId: "42", runId: "12345" }, adapters(), new AbortController().signal,
  );
  assert.equal(result.stage, "pull-request-opened");
  assert.equal(result.branch, "agent/issue-42-repair");
  assert.equal(result.pullRequestUrl, "https://github.com/example/repo/pull/42");
  assert.equal(result.evidence.some((item) => item.id === "checks-1"), true);
});

test("GitHub development agent never opens a PR when required checks fail", async () => {
  let createPrCalled = false;
  const result = await runGitHubDevelopmentAgent({ issueId: "42" }, adapters({
    runChecks: async () => ({ passed: false, evidence: [evidence("checks-failed")], detail: "tests failed" }),
    createPullRequest: async () => {
      createPrCalled = true;
      return { url: "https://github.com/example/repo/pull/42", evidence: [evidence("pr-1")] };
    },
  }), new AbortController().signal);
  assert.equal(result.stage, "failed");
  assert.match(result.detail, /tests failed/);
  assert.equal(createPrCalled, false);
});

test("GitHub development agent requires explicit host approval for high-risk changes", async () => {
  let branchCalled = false;
  const result = await runGitHubDevelopmentAgent({ issueId: "42" }, adapters({
    analyze: async () => ({
      objective: "change authentication policy", severity: "high", evidence: [evidence("issue-1")],
    }),
    propose: async () => ({
      summary: "Change authentication policy",
      files: [{ path: "src/auth/policy.ts", content: "export const enabled = true;" }],
      evidenceIds: ["issue-1"],
    }),
    createBranch: async () => { branchCalled = true; return [evidence("branch-1")]; },
  }), new AbortController().signal);
  assert.equal(result.stage, "rejected");
  assert.match(result.detail, /explicit host approval/);
  assert.equal(branchCalled, false);
});

test("GitHub development agent rejects unsafe patch paths before branch creation", async () => {
  let branchCalled = false;
  const result = await runGitHubDevelopmentAgent({ issueId: "42" }, adapters({
    propose: async () => ({
      summary: "write outside repository",
      files: [{ path: "../.env", content: "TOKEN=leak" }],
      evidenceIds: ["issue-1", "run-1"],
    }),
    createBranch: async () => { branchCalled = true; return [evidence("branch-1")]; },
  }), new AbortController().signal);
  assert.equal(result.stage, "rejected");
  assert.equal(branchCalled, false);
});

test("GitHub development agent rejects untrusted analysis and closed issues", async () => {
  const badAnalysis = await runGitHubDevelopmentAgent({ issueId: "42" }, adapters({
    analyze: async () => ({
      objective: "claimed fix", severity: "low",
      evidence: [{ id: "fake", source: "model", summary: "untrusted" } as never],
    }),
  }), new AbortController().signal);
  assert.equal(badAnalysis.stage, "rejected");

  const closedIssue = await runGitHubDevelopmentAgent({ issueId: "42" }, adapters({
    getIssue: async () => ({
      id: "42", title: "Closed", body: "", url: "https://github.com/example/repo/issues/42", state: "closed",
    }),
  }), new AbortController().signal);
  assert.equal(closedIssue.stage, "rejected");
});

test("GitHub development agent rejects invalid identifiers without calling GitHub", async () => {
  let fetched = false;
  const result = await runGitHubDevelopmentAgent({ issueId: "../main" }, adapters({
    getIssue: async () => { fetched = true; throw new Error("must not fetch"); },
  }), new AbortController().signal);
  assert.equal(result.stage, "rejected");
  assert.equal(fetched, false);
});


test("GitHub development agent requires approval for workflow changes even when model labels them low risk", async () => {
  let branchCalled = false;
  const result = await runGitHubDevelopmentAgent({ issueId: "42" }, adapters({
    analyze: async () => ({
      objective: "tune CI workflow", severity: "low", evidence: [evidence("issue-1")],
    }),
    propose: async () => ({
      summary: "Change workflow permissions",
      files: [{ path: ".github\\\\workflows\\\\sofia-ci.yml", content: "permissions: {}" }],
      evidenceIds: ["issue-1"],
    }),
    createBranch: async () => { branchCalled = true; return [evidence("branch-1")]; },
  }), new AbortController().signal);
  assert.equal(result.stage, "rejected");
  assert.match(result.detail, /explicit host approval/);
  assert.equal(branchCalled, false);
});
