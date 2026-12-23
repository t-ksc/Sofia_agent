import assert from "node:assert/strict";
import test from "node:test";
import { createTrustedPrincipalApproval } from "./approval.js";

test("trusted principals can autonomously approve bounded workspace writes", async () => {
  const approve = createTrustedPrincipalApproval(["discord:123"]);
  assert.equal(await approve({
    runId: "run-1",
    principalId: "discord:123",
    toolName: "workspace.write_file",
    input: { path: "src/app.ts", content: "updated" },
    actionHash: "hash",
    risk: "medium",
  }), true);
});

test("trusted principals cannot autonomously approve shell, network, or high-risk actions", async () => {
  const approve = createTrustedPrincipalApproval(["discord:123"]);
  for (const request of [
    { toolName: "terminal.run", risk: "high" as const },
    { toolName: "browser.goto", risk: "medium" as const },
    { toolName: "workspace.write_file", risk: "high" as const },
  ]) {
    assert.equal(await approve({
      runId: "run-denied",
      principalId: "discord:123",
      input: {},
      actionHash: "hash",
      ...request,
    }), false);
  }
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
