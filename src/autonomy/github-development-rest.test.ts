import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubDevelopmentRestAdapters } from "./github-development-rest.js";

const controller = () => new AbortController().signal;
const tokenProvider = async () => "ghs_test_installation_token_123456";

test("GitHub REST adapter reads an open issue using host-provided authentication", async () => {
  let authorization = "";
  const adapters = createGitHubDevelopmentRestAdapters({
    owner: "acme",
    repository: "sofia",
    baseBranch: "main",
    getInstallationToken: tokenProvider,
    fetch: async (_input, init) => {
      authorization = new Headers(init?.headers).get("Authorization") ?? "";
      return new Response(JSON.stringify({
        number: 17,
        title: "Repair the job runner",
        body: "Failure evidence",
        html_url: "https://github.com/acme/sofia/issues/17",
        state: "open",
      }), { status: 200 });
    },
  });
  const issue = await adapters.getIssue("17", controller());
  assert.equal(issue.id, "17");
  assert.equal(issue.title, "Repair the job runner");
  assert.equal(authorization, "Bearer ghs_test_installation_token_123456");
});

test("GitHub REST adapter refuses issue pull requests and non-numeric IDs", async () => {
  let called = false;
  const adapters = createGitHubDevelopmentRestAdapters({
    owner: "acme",
    repository: "sofia",
    baseBranch: "main",
    getInstallationToken: tokenProvider,
    fetch: async () => {
      called = true;
      return new Response(JSON.stringify({
        number: 17, title: "PR masquerading as issue", html_url: "https://github.com/acme/sofia/pull/17",
        state: "open", pull_request: {},
      }), { status: 200 });
    },
  });
  await assert.rejects(() => adapters.getIssue("x", controller()), /numeric/);
  assert.equal(called, false);
  await assert.rejects(() => adapters.getIssue("17", controller()), /invalid issue record/);
});

test("GitHub REST adapter creates only the dedicated issue branch from the configured base", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const adapters = createGitHubDevelopmentRestAdapters({
    owner: "acme",
    repository: "sofia",
    baseBranch: "main",
    getInstallationToken: tokenProvider,
    fetch: async (input, init) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      return new Response(JSON.stringify(
        url.endsWith("/git/ref/heads/main")
          ? { object: { sha: "a".repeat(40) } }
          : { ref: "refs/heads/agent/issue-17-repair" },
      ), { status: 201 });
    },
  });
  const ev = await adapters.createBranch({ issueId: "17", branch: "agent/issue-17-repair" }, controller());
  assert.equal(ev.length, 1);
  assert.equal(calls[0]?.method, "GET");
  assert.equal(calls[1]?.method, "POST");
  assert.deepEqual(JSON.parse(calls[1]?.body ?? "{}"), {
    ref: "refs/heads/agent/issue-17-repair",
    sha: "a".repeat(40),
  });
  await assert.rejects(
    () => adapters.createBranch({ issueId: "17", branch: "main" }, controller()),
    /dedicated agent branch/,
  );
});

test("GitHub REST adapter commits a validated multi-file patch atomically to the issue branch", async () => {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const adapters = createGitHubDevelopmentRestAdapters({
    owner: "acme",
    repository: "sofia",
    baseBranch: "main",
    getInstallationToken: tokenProvider,
    fetch: async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
      if (url.endsWith("/git/ref/heads/agent%2Fissue-17-repair")) {
        return new Response(JSON.stringify({ object: { sha: "a".repeat(40) } }), { status: 200 });
      }
      if (url.endsWith("/git/commits/" + "a".repeat(40))) {
        return new Response(JSON.stringify({ tree: { sha: "b".repeat(40) } }), { status: 200 });
      }
      if (url.endsWith("/git/trees")) return new Response(JSON.stringify({ sha: "c".repeat(40) }), { status: 201 });
      if (url.endsWith("/git/commits")) return new Response(JSON.stringify({ sha: "d".repeat(40) }), { status: 201 });
      if (url.endsWith("/git/refs/heads/agent%2Fissue-17-repair")) {
        return new Response(JSON.stringify({ object: { sha: "d".repeat(40) } }), { status: 200 });
      }
      return new Response("Unexpected request", { status: 500 });
    },
  });
  const ev = await adapters.applyPatch({
    branch: "agent/issue-17-repair",
    patch: {
      summary: "Add two safe files",
      evidenceIds: ["host-1"],
      files: [
        { path: "src/repair.ts", content: "export const repaired = true;\\n" },
        { path: "src/repair.test.ts", content: "export const verified = true;\\n" },
      ],
    },
  }, controller());
  assert.equal(ev.length, 1);
  const treeCall = calls.find(call => call.url.endsWith("/git/trees"));
  assert.ok(treeCall);
  const treeBody = JSON.parse(treeCall.body ?? "{}") as { base_tree: string; tree: Array<{ path: string; content: string }> };
  assert.equal(treeBody.base_tree, "b".repeat(40));
  assert.deepEqual(treeBody.tree.map(file => file.path), ["src/repair.ts", "src/repair.test.ts"]);
  const refUpdate = calls.find(call => call.method === "PATCH");
  assert.ok(refUpdate);
  assert.ok(refUpdate.url.endsWith("/git/refs/heads/agent%2Fissue-17-repair"));
  assert.deepEqual(JSON.parse(refUpdate.body ?? "{}"), { sha: "d".repeat(40), force: false });
  assert.equal(calls.some(call => call.url.includes("/contents/")), false);
  await assert.rejects(() => adapters.applyPatch({
    branch: "agent/issue-17-repair",
    patch: { summary: "unsafe", evidenceIds: ["host-1"], files: [{ path: "../escape", content: "x" }] },
  }, controller()), /unsafe or duplicate/);
});

test("GitHub REST adapter opens a draft PR and never requests merge", async () => {
  let requestBody: Record<string, unknown> = {};
  const adapters = createGitHubDevelopmentRestAdapters({
    owner: "acme",
    repository: "sofia",
    baseBranch: "main",
    getInstallationToken: tokenProvider,
    fetch: async (_input, init) => {
      requestBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(JSON.stringify({
        number: 99,
        html_url: "https://github.com/acme/sofia/pull/99",
      }), { status: 201 });
    },
  });
  const result = await adapters.createPullRequest({
    issue: { id: "17", title: "Repair runner", body: "", url: "https://github.com/acme/sofia/issues/17", state: "open" },
    branch: "agent/issue-17-repair",
    title: "fix: repair runner",
    body: "Validated change",
  }, controller());
  assert.equal(result.url, "https://github.com/acme/sofia/pull/99");
  assert.equal(requestBody.head, "agent/issue-17-repair");
  assert.equal(requestBody.base, "main");
  assert.equal(requestBody.draft, true);
  assert.equal("merge_method" in requestBody, false);
});
