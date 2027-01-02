import assert from "node:assert/strict";
import test from "node:test";
import { RegistryToolGateway } from "../brain/registry-tool-gateway.js";
import { createToolRegistry } from "../tools/registry.js";
import { defaultPolicy } from "./policy.js";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import { redactEnvSecrets } from "./env-redact.js";

function runtime(): WorkspaceRuntime {
  return {
    platform: "linux",
    async cwd() { return "/workspace"; },
    async readFile() { return "ok"; },
    async writeFile() {},
    async listFiles() { return []; },
    async search() { return []; },
    async run() { return { stdout: "SOFIA_API_KEY=should-not-leak", stderr: "", code: 0 }; },
    async git() { return { stdout: "", stderr: "", code: 0 }; },
  };
}

test("owner gating blocks side-effecting tools for non-owners", async () => {
  const gateway = new RegistryToolGateway(
    {
      runtime: runtime(),
      tools: createToolRegistry([{
        name: "terminal.run",
        description: "shell",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
        async execute() { return { stdout: "ran", stderr: "", code: 0 }; },
      }]),
    },
    { ...defaultPolicy, allowShell: true, allowNetwork: true },
    async () => true,
    undefined,
    undefined,
    undefined,
    { ownerPrincipals: ["discord:owner"], ownerFullAccess: true, enforceOwnerGating: true },
  );
  const denied = await gateway.execute(
    { tool: "terminal.run", input: { command: "uname" } },
    { runId: "gate-1", principalId: "discord:stranger", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(denied.ok, false);
  assert.match(denied.error?.message ?? "", /Only the owner/);
});

test("shell output redacts environment secrets", async () => {
  const previous = process.env.SOFIA_API_KEY;
  process.env.SOFIA_API_KEY = "super-secret-api-key-value";
  try {
    assert.equal(redactEnvSecrets("token super-secret-api-key-value leaked").includes("super-secret-api-key-value"), false);
    const gateway = new RegistryToolGateway(
      {
        runtime: runtime(),
        tools: createToolRegistry([{
          name: "terminal.run",
          description: "shell",
          inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
          async execute() { return { stdout: "value=" + process.env.SOFIA_API_KEY, stderr: "", code: 0 }; },
        }]),
      },
      { ...defaultPolicy, allowShell: true, allowNetwork: true },
      async () => true,
    );
    const result = await gateway.execute(
      { tool: "terminal.run", input: { command: "env" } },
      { runId: "redact-1", principalId: "discord:owner", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
    );
    assert.equal(result.ok, true, result.error?.message);
    assert.equal(JSON.stringify(result.data).includes("super-secret-api-key-value"), false);
  } finally {
    if (previous === undefined) delete process.env.SOFIA_API_KEY;
    else process.env.SOFIA_API_KEY = previous;
  }
});
