import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { createGitHubDevelopmentWorktreeResolver } from "./github-development-worktree.js";

test("rejects untrusted branch names before invoking git", async () => {
  let calls = 0;
  const resolve = createGitHubDevelopmentWorktreeResolver({ repoRoot: "/repo", runGit: async () => { calls++; return ""; } });
  await assert.rejects(resolve("main", new AbortController().signal), /issue-scoped/);
  assert.equal(calls, 0);
});

test("fetches exact issue branch and provides idempotent cleanup", async () => {
  const calls: string[][] = [];
  const resolve = createGitHubDevelopmentWorktreeResolver({
    repoRoot: process.cwd(), tempRoot: tmpdir(),
    runGit: async args => {
      calls.push(args);
      if (args[0] === "rev-parse") return "a".repeat(40);
      return "";
    },
  });
  const workspace = await resolve("agent/issue-42-repair", new AbortController().signal);
  assert.equal(workspace.disposable, true);
  assert.ok(calls.some(args => args[0] === "fetch" && args.includes("refs/heads/agent/issue-42-repair:refs/remotes/origin/agent/issue-42-repair")));
  await workspace.cleanup();
  await workspace.cleanup();
  assert.ok(calls.some(args => args[0] === "worktree" && args[1] === "remove"));
});

test("cleans up when checkout verification fails", async () => {
  const calls: string[][] = [];
  const resolve = createGitHubDevelopmentWorktreeResolver({
    repoRoot: "/repo", tempRoot: "/tmp",
    runGit: async args => {
      calls.push(args);
      if (args[0] === "rev-parse") return calls.filter(call => call[0] === "rev-parse").length === 1 ? "a".repeat(40) : "b".repeat(40);
      return "";
    },
  });
  await assert.rejects(resolve("agent/issue-7-repair", new AbortController().signal), /did not match/);
  assert.ok(calls.some(args => args[0] === "worktree" && args[1] === "remove"));
});
