import { test } from "node:test";
import assert from "node:assert/strict";
import { createGitHubAutonomousDevelopmentAdapters } from "./github-adapters.js";

test("GitHub adapters observe repository state and publish only verified draft PRs", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    let data: unknown;
    if (url.endsWith("/repos/acme/sofia")) {
      data = { full_name: "acme/sofia", default_branch: "main" };
    } else if (url.endsWith("/branches/main")) {
      data = { commit: { sha: "a".repeat(40) } };
    } else if (url.includes("/pulls?")) {
      data = [];
    } else if (url.includes("/issues?")) {
      data = [{ number: 7, title: "Fix a bug", labels: [{ name: "bug" }] }];
    } else if (url.includes("/check-runs?")) {
      data = { check_runs: [{ name: "typecheck", status: "completed", conclusion: "failure", html_url: "https://github.com/acme/sofia/actions/1" }] };
    } else if (url.endsWith("/pulls")) {
      data = { title: "Fix a bug", html_url: "https://github.com/acme/sofia/pull/8", number: 8, draft: true };
    } else {
      throw new Error("Unexpected GitHub URL: " + url);
    }
    return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
  };

  const adapters = createGitHubAutonomousDevelopmentAdapters({
    repository: "acme/sofia",
    token: "test-token",
    fetch: fetcher,
    plan: async task => ({ ...task, steps: ["fix"], rollback: "revert" }),
    implement: async (_plan, snapshot) => ({ branch: "sofia/fix-bug", baseSha: snapshot.baseSha, changedPaths: ["src/fix.ts"], diffStat: "1 file changed" }),
    verify: async () => ({ passed: true, checks: [{ name: "typecheck", exitCode: 0, summary: "passed" }], evidenceIds: ["run-1"] }),
    repair: async (_plan, change) => change,
    recordOutcome: async () => undefined,
  });

  const snapshot = await adapters.observe();
  assert.equal(snapshot.baseBranch, "main");
  assert.equal(snapshot.failingChecks[0]?.name, "typecheck");
  assert.equal(snapshot.issues[0]?.id, "7");

  const task = { id: "issue-7", title: "Fix a bug", description: "Fix it", risk: "low" as const, acceptanceCriteria: ["It works"] };
  const plan = await adapters.plan(task, snapshot);
  const change = await adapters.implement(plan, snapshot, 0);
  const evidence = await adapters.verify(plan, change);
  const pull = await adapters.publishDraft(plan, change, evidence);

  assert.deepEqual(pull, { url: "https://github.com/acme/sofia/pull/8", number: 8, draft: true });
  const createCall = calls.find(call => call.url.endsWith("/pulls") && call.init?.method === "POST");
  assert.ok(createCall);
  const payload = JSON.parse(String(createCall.init?.body)) as { draft: boolean; base: string };
  assert.equal(payload.draft, true);
  assert.equal(payload.base, "main");
});

test("GitHub adapters reject draft publication without verification evidence", async () => {
  const adapters = createGitHubAutonomousDevelopmentAdapters({
    repository: "acme/sofia",
    token: "test-token",
    fetch: async () => new Response("{}", { status: 200 }),
    plan: async task => ({ ...task, steps: [], rollback: "revert" }),
    implement: async () => ({ branch: "sofia/branch", baseSha: "a".repeat(40), changedPaths: [], diffStat: "" }),
    verify: async () => ({ passed: false, checks: [], evidenceIds: [] }),
    repair: async (_plan, change) => change,
    recordOutcome: async () => undefined,
  });
  await assert.rejects(() => adapters.publishDraft(
    { id: "x", title: "x", description: "x", risk: "low", acceptanceCriteria: ["x"], steps: [], rollback: "revert" },
    { branch: "sofia/branch", baseSha: "a".repeat(40), changedPaths: [], diffStat: "" },
    { passed: false, checks: [], evidenceIds: [] },
  ), /requires passing/);
});


test("GitHub adapters can plan directly through Sofia BrainReasoner", async () => {
  const adapters = createGitHubAutonomousDevelopmentAdapters({
    repository: "acme/sofia",
    token: "test-token",
    fetch: async () => new Response("{}", { status: 200 }),
    reasoner: {
      async prepare(_request, options) {
        return {
          inputTokens: 12,
          async invoke(args) {
            args.signal.throwIfAborted();
            return {
              value: { steps: ["Inspect the failing check", "Implement the smallest fix"], rollback: "Revert the isolated branch" },
              usage: { inputTokens: 12, outputTokens: 20 },
            };
          },
        };
      },
      },
  });
  const task = { id: "issue-9", title: "Fix check", description: "Fix failing check", risk: "medium" as const, acceptanceCriteria: ["check passes"] };
  const plan = await adapters.plan(task, {
    repository: "acme/sofia",
    baseBranch: "main",
    baseSha: "b".repeat(40),
    openPullRequestTitles: [],
    failingChecks: [{ name: "typecheck" }],
    issues: [],
  });
  assert.equal(plan.id, task.id);
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.rollback, "Revert the isolated branch");
});
