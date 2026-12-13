import { test } from "node:test";
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { createIsolatedGitWorkspace, isSafeGitWorkspacePath } from "./isolated-git-workspace.js";

const snapshot = {
  repository: "acme/sofia",
  baseBranch: "main",
  baseSha: "a".repeat(40),
  openPullRequestTitles: [],
  failingChecks: [],
  issues: [],
};

test("workspace bootstraps a detached commit into a dedicated task branch", async () => {
  const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
  const workspace = await createIsolatedGitWorkspace(snapshot, "issue-17", {
    repository: "acme/sofia",
    token: "github-test-secret",
    execute: async (file, args, config) => {
      calls.push({ file, args, env: config.env });
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  try {
    assert.match(workspace.branch, /^sofia\/autonomy\/issue-17$/);
    assert.equal(workspace.baseSha, snapshot.baseSha);
    assert.deepEqual(calls.map(call => call.args[0]), ["init", "remote", "fetch", "checkout"]);
    assert.equal(calls[2]?.args.at(-1), snapshot.baseSha);
    assert.equal(calls[1]?.args.at(-1), "https://github.com/acme/sofia.git");
    assert.equal(calls[2]?.env.GIT_CONFIG_VALUE_0?.includes("github-test-secret"), false);
    assert.equal(calls[2]?.env.GIT_CONFIG_VALUE_0?.startsWith("AUTHORIZATION: Basic "), true);
    assert.equal(calls.some(call => call.args.join(" ").includes("github-test-secret")), false);
  } finally {
    await workspace.close();
  }
  await assert.rejects(() => workspace.git(["status"]), /already closed/);
});

test("workspace blocks unapproved commands and unsafe task identity", async () => {
  let calls = 0;
  const workspace = await createIsolatedGitWorkspace(snapshot, "issue-18", {
    repository: "acme/sofia",
    token: "test",
    execute: async () => { calls += 1; return { stdout: "", stderr: "", code: 0 }; },
  });
  try {
    await assert.rejects(() => workspace.run("bash", ["-c", "echo unsafe"]), /not permitted/);
    await assert.rejects(() => workspace.run("npm", ["run", "postinstall"]), /not on the verification allowlist/);
    await assert.rejects(() => workspace.run("npm", ["ci"]), /must be offline and lifecycle scripts disabled/);
    await assert.rejects(() => workspace.git(["config", "--global", "core.hooksPath", "/tmp"]), /not permitted/);
    assert.equal(calls, 4);
  } finally {
    await workspace.close();
  }
  await assert.rejects(() => createIsolatedGitWorkspace(snapshot, "../escape", {
    repository: "acme/sofia", token: "test",
  }), /unsupported characters/);
});

test("workspace path policy excludes traversal, secrets, dependencies and Git metadata", () => {
  assert.equal(isSafeGitWorkspacePath("src/feature/index.ts"), true);
  for (const path of ["../secret", "/etc/passwd", ".git/config", "node_modules/pkg/index.js", ".env", "src/id_rsa", "src/key.pem", ".npmrc", ".sofia/evolution.json", "dist/index.js", "src\\windows.ts"]) {
    assert.equal(isSafeGitWorkspacePath(path), false, path);
  }
});


test("withIsolatedGitWorkspace removes the checkout when the task fails", async () => {
  let root = "";
  await assert.rejects(() => import("./isolated-git-workspace.js").then(({ withIsolatedGitWorkspace }) =>
    withIsolatedGitWorkspace(snapshot, "issue-19", {
      repository: "acme/sofia",
      token: "test",
      execute: async () => ({ stdout: "", stderr: "", code: 0 }),
    }, async workspace => {
      root = workspace.root;
      throw new Error("simulated implementation failure");
    }),
  ), /simulated implementation failure/);
  await assert.rejects(() => access(root));
});


test("workspace commits only staged safe paths and pushes the task branch", async () => {
  const calls: string[][] = [];
  const workspace = await createIsolatedGitWorkspace(snapshot, "issue-20", {
    repository: "acme/sofia",
    token: "test",
    execute: async (_file, args) => {
      calls.push(args);
      if (args[0] === "diff" && args.includes("--cached")) return { stdout: "src/fix.ts\\n", stderr: "", code: 0 };
      if (args[0] === "diff" && args.includes("--name-only")) return { stdout: "src/fix.ts\\n", stderr: "", code: 0 };
      return { stdout: "", stderr: "", code: 0 };
    },
  });
  try {
    const committed = await workspace.commit("Fix a bounded issue");
    assert.deepEqual(committed, ["src/fix.ts"]);
    await workspace.push();
    assert.ok(calls.some(args => args[0] === "commit" && args.includes("Fix a bounded issue")));
    assert.ok(calls.some(args => args[0] === "push" && args.includes("HEAD:refs/heads/sofia/autonomy/issue-20")));
  } finally {
    await workspace.close();
  }
});
