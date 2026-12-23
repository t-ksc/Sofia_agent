import assert from "node:assert/strict";
import test from "node:test";
import { createTrustedPrincipalApproval } from "./approval.js";

test("trusted principals can autonomously approve non-critical actions", async () => {
  const approve = createTrustedPrincipalApproval(["discord:123"]);
  assert.equal(await approve({
    runId: "run-1",
    principalId: "discord:123",
    toolName: "terminal.run",
    input: { command: "npm", args: ["test"] },
    actionHash: "hash",
    risk: "high",
  }), true);
});

test("untrusted principals cannot autonomously approve actions", async () => {
  const approve = createTrustedPrincipalApproval(["discord:123"]);
  assert.equal(await approve({
    runId: "run-2",
    principalId: "discord:456",
    toolName: "workspace.write_file",
    input: { path: "src/app.ts" },
    actionHash: "hash",
    risk: "medium",
  }), false);
});

test("critical actions remain blocked even for trusted principals", async () => {
  const approve = createTrustedPrincipalApproval(["discord:123"]);
  assert.equal(await approve({
    runId: "run-3",
    principalId: "discord:123",
    toolName: "git.run",
    input: { args: ["push", "--force"] },
    actionHash: "hash",
    risk: "critical",
  }), false);
});
