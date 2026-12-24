import assert from "node:assert/strict";
import test from "node:test";
import { createGitHubDevelopmentCheckRunner } from "./github-development-sandbox.js";
import type { Sandbox, SandboxLimits } from "../sandbox.js";

function sandbox(
  isolation: Sandbox["isolation"],
  run: Sandbox["run"],
): Sandbox {
  return { isolation, run };
}

test("isolated GitHub check runner executes typecheck, tests, and build without network", async () => {
  const calls: Array<{ command: string; args: string[]; limits: SandboxLimits }> = [];
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("container", async (command, args, limits) => {
      calls.push({ command, args, limits });
      return { stdout: "", stderr: "", code: 0 };
    }),
    resolveWorkspace: async (branch) => {
      assert.equal(branch, "agent/issue-42-repair");
      return { root: "/tmp/sofia-disposable-42", disposable: true };
    },
  });

  const result = await runChecks({ branch: "agent/issue-42-repair", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, true);
  assert.equal(result.evidence.length, 3);
  assert.deepEqual(calls.map((call) => call.args), [
    ["run", "typecheck"],
    ["test"],
    ["run", "build"],
  ]);
  assert.ok(calls.every((call) => call.command === "npm" && call.limits.allowNetwork === false));
});

test("isolated GitHub check runner refuses process isolation", async () => {
  let resolved = false;
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("process", async () => ({ stdout: "", stderr: "", code: 0 })),
    resolveWorkspace: async () => {
      resolved = true;
      return { root: "/tmp/unused", disposable: true };
    },
  });
  const result = await runChecks({ branch: "agent/issue-42-repair", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, false);
  assert.match(result.detail, /container isolation/);
  assert.equal(resolved, false);
});

test("isolated GitHub check runner stops on the first failed command", async () => {
  const calls: string[][] = [];
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("container", async (_command, args) => {
      calls.push(args);
      return { stdout: "", stderr: "", code: 2 };
    }),
    resolveWorkspace: async () => ({ root: "/tmp/sofia-disposable-42", disposable: true }),
  });
  const result = await runChecks({ branch: "agent/issue-42-repair", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, false);
  assert.match(result.detail, /typecheck/);
  assert.equal(calls.length, 1);
});

test("isolated GitHub check runner rejects non-agent branches", async () => {
  let resolved = false;
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: sandbox("container", async () => ({ stdout: "", stderr: "", code: 0 })),
    resolveWorkspace: async () => {
      resolved = true;
      return { root: "/tmp/unused", disposable: true };
    },
  });
  const result = await runChecks({ branch: "main", issueId: "42" }, new AbortController().signal);
  assert.equal(result.passed, false);
  assert.equal(resolved, false);
});
