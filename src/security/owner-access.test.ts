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

test("SOFIA_OWNER_FULL_ACCESS grants authenticated agent runs broad tool access without owner-ID coupling", async () => {
  let executed = 0;
  let approvalCalls = 0;
  const gateway = new RegistryToolGateway(
    {
      runtime: runtime(),
      tools: createToolRegistry([{
        name: "terminal.run",
        description: "shell",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
        async execute() { executed += 1; return { stdout: "ran", stderr: "", code: 0 }; },
      }]),
    },
    { ...defaultPolicy, allowShell: true, allowNetwork: true },
    async () => { approvalCalls += 1; return false; },
    undefined,
    undefined,
    undefined,
    { ownerPrincipals: ["discord:owner"], ownerFullAccess: true, ownerAutoApprove: true, enforceOwnerGating: true },
  );
  const result = await gateway.execute(
    { tool: "terminal.run", input: { command: "uname" } },
    { runId: "full-access-agent-run", principalId: "discord:authenticated-user", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(executed, 1);
  assert.equal(approvalCalls, 0);
});

test("full access does not silently approve irreversible actions", async () => {
  let executed = 0;
  let approvalCalls = 0;
  const gateway = new RegistryToolGateway(
    {
      runtime: runtime(),
      tools: createToolRegistry([{
        name: "terminal.run",
        description: "shell",
        inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"], additionalProperties: false },
        async execute() { executed += 1; return { stdout: "ran", stderr: "", code: 0 }; },
      }]),
    },
    { ...defaultPolicy, allowShell: true, allowNetwork: true },
    async () => { approvalCalls += 1; return false; },
    undefined,
    undefined,
    undefined,
    { ownerPrincipals: ["discord:owner"], ownerFullAccess: true, ownerAutoApprove: true, enforceOwnerGating: true },
  );
  const result = await gateway.execute(
    { tool: "terminal.run", input: { command: "send email to customer" } },
    { runId: "full-access-irreversible", principalId: "discord:authenticated-user", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(result.ok, false);
  assert.equal(executed, 0);
  assert.equal(approvalCalls, 1);
});

test("non-owner can perform public GET fetches but not POST fetches", async () => {
  const { isSideEffectingTool } = await import("./owner-access.js");
  assert.equal(isSideEffectingTool("http.fetch", ["network", "read"], { url: "https://example.com" }), false);
  assert.equal(isSideEffectingTool("http.fetch", ["network", "read"], { url: "https://example.com", method: "HEAD" }), false);
  assert.equal(isSideEffectingTool("http.fetch", ["network", "read"], { url: "https://example.com", method: "POST", body: "x=1" }), true);
  const { isIdempotentRetryableCall } = await import("../brain/tool-retry.js");
  assert.equal(isIdempotentRetryableCall("http.fetch", { url: "https://example.com" }, ["network", "read"]), true);
  assert.equal(isIdempotentRetryableCall("http.fetch", { url: "https://example.com", method: "POST" }, ["network", "read"]), false);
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

test("Telegram allowlist users are not implicitly promoted to Sofia owners", async () => {
  const { loadOwnerPrincipals } = await import("./owner-access.js");
  const principals = loadOwnerPrincipals({
    TELEGRAM_ALLOWED_USER_IDS: "111,222",
    TELEGRAM_BOT_TOKEN: "configured",
    SOFIA_API_KEY: "general-api-key",
  } as NodeJS.ProcessEnv);
  assert.deepEqual(principals, []);
});

test("only explicitly configured Telegram owner IDs receive owner identity", async () => {
  const { loadOwnerPrincipals } = await import("./owner-access.js");
  const principals = loadOwnerPrincipals({
    TELEGRAM_ALLOWED_USER_IDS: "111,222",
    SOFIA_OWNER_TELEGRAM_USER_IDS: "999,888",
  } as NodeJS.ProcessEnv);
  assert.deepEqual(principals, ["telegram:999", "telegram:888"]);
});

test("Discord allowlist users are not implicitly promoted to Sofia owners", async () => {
  const { loadOwnerPrincipals } = await import("./owner-access.js");
  const principals = loadOwnerPrincipals({
    DISCORD_ALLOWED_USER_IDS: "111,222",
    DISCORD_BOT_TOKEN: "configured",
  } as NodeJS.ProcessEnv);
  assert.deepEqual(principals, []);
});

test("owner routine auto-approval defaults on and can be disabled explicitly", async () => {
  const { loadOwnerAccessConfig } = await import("./owner-access.js");
  const defaults = loadOwnerAccessConfig({ SOFIA_OWNER_TELEGRAM_USER_IDS: "999" } as NodeJS.ProcessEnv);
  assert.equal(defaults.ownerAutoApprove, true);
  assert.deepEqual(defaults.ownerPrincipals, ["telegram:999"]);
  const disabled = loadOwnerAccessConfig({
    SOFIA_OWNER_TELEGRAM_USER_IDS: "999",
    SOFIA_OWNER_AUTO_APPROVE: "off",
  } as NodeJS.ProcessEnv);
  assert.equal(disabled.ownerAutoApprove, false);
});
