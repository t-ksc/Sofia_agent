import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubDevelopmentCheckRunner } from "./github-development-sandbox.js";
import type { Sandbox, SandboxLimits } from "../sandbox.js";

function sandbox(isolation: Sandbox["isolation"], run: Sandbox["run"]): Sandbox { return { isolation, run }; }
function workspace(cleanup: () => Promise<void> = async () => {}) {
  return { root: "/tmp/sofia-disposable-42", disposable: true as const, cleanup };
}

test("runs typecheck, tests, build without network and cleans up", async () => {
  const calls: Array<{ command: string; args: string[]; limits: SandboxLimits }> = [];
  let cleaned = 0;
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("container", async (command, args, limits) => { calls.push({ command, args, limits }); return { stdout: "", stderr: "", code: 0 }; }),
    resolveWorkspace: async branch => { assert.equal(branch, "agent/issue-42-repair"); return workspace(async () => { cleaned++; }); },
  });
  const result = await runChecks({ branch: "agent/issue-42-repair", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, true);
  assert.equal(result.evidence.length, 3);
  assert.deepEqual(calls.map(call => call.args), [["run", "typecheck"], ["test"], ["run", "build"]]);
  assert.ok(calls.every(call => call.command === "npm" && call.limits.allowNetwork === false));
  assert.equal(cleaned, 1);
});

test("refuses process isolation", async () => {
  let resolved = false;
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("process", async () => ({ stdout: "", stderr: "", code: 0 })),
    resolveWorkspace: async () => { resolved = true; return workspace(); },
  });
  const result = await runChecks({ branch: "agent/issue-42-repair", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, false);
  assert.match(result.detail, /container isolation/);
  assert.equal(resolved, false);
});

test("stops on first failed command and cleans up", async () => {
  const calls: string[][] = [];
  let cleaned = 0;
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("container", async (_command, args) => { calls.push(args); return { stdout: "", stderr: "", code: 2 }; }),
    resolveWorkspace: async () => workspace(async () => { cleaned++; }),
  });
  const result = await runChecks({ branch: "agent/issue-42-repair", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, false);
  assert.match(result.detail, /typecheck/);
  assert.equal(calls.length, 1);
  assert.equal(cleaned, 1);
});

test("cleanup failure prevents successful check result", async () => {
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("container", async () => ({ stdout: "", stderr: "", code: 0 })),
    resolveWorkspace: async () => workspace(async () => { throw new Error("private path"); }),
  });
  const result = await runChecks({ branch: "agent/issue-42-repair", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, false);
  assert.match(result.detail, /cleanup failed/);
});

test("rejects mismatched issue and branch before resolving", async () => {
  let resolved = false;
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("container", async () => ({ stdout: "", stderr: "", code: 0 })),
    resolveWorkspace: async () => { resolved = true; return workspace(); },
  });
  const result = await runChecks({ branch: "agent/issue-43-repair", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, false);
  assert.equal(resolved, false);
});
