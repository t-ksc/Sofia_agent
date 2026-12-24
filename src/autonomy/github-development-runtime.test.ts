import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubDevelopmentRuntime } from "./github-development-runtime.js";
import type { Sandbox } from "../sandbox.js";

test("runtime refuses a non-container sandbox before any GitHub operation", () => {
  const sandbox: Sandbox = {
    isolation: "process",
    run: async () => ({ stdout: "", stderr: "", code: 0 }),
  };
  assert.throws(() => createGitHubDevelopmentRuntime({
    github: { owner: "owner", repository: "repo", baseBranch: "main", getInstallationToken: async () => "token-value-long-enough" },
    worktree: { repoRoot: process.cwd(), expectedRemoteUrl: "https://github.com/owner/repo" },
    sandbox,
    analyze: async () => ({ objective: "x", severity: "low", evidence: [] }),
    propose: async () => ({ summary: "x", files: [], evidenceIds: [] }),
    validatePatch: async () => ({ passed: false, evidence: [], detail: "no" }),
  }), /container-isolated Sandbox/);
});
