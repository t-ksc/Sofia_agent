import assert from "node:assert/strict";
import test from "node:test";
import { RegistryToolGateway } from "./registry-tool-gateway.js";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import { createToolRegistry } from "../tools/registry.js";
import { createBuiltinTools } from "../tools/builtin.js";
import { defaultPolicy } from "../security/policy.js";
import { SecurityController } from "../security/controller.js";
import type { SecurityAuditEvent, SecurityAuditSink } from "../security/audit.js";
import { MapToolRegistry } from "../tools/types.js";

function runtime(): WorkspaceRuntime {
  const files = new Map<string, string>([["src/app.ts", "const x = 1;"]]);
  return {
    platform: "linux",
    async cwd() { return "/workspace"; },
    async readFile(path) {
      const value = files.get(path);
      if (value === undefined) throw new Error("missing");
      return value;
    },
    async writeFile(path, content) { files.set(path, content); },
    async listFiles() { return [...files.keys()]; },
    async search(query) {
      return [...files.entries()]
        .flatMap(([path, content]) =>
          content.includes(query) ? [path + ":1:" + content] : []);
    },
    async run() { return { stdout: "", stderr: "", code: 0 }; },
    async git(args) {
      if (args[0] === "status") {
        return { stdout: " M src/app.ts\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    },
  };
}

test("snapshot detects content changes even when the path stays modified", async () => {
  const rt = runtime();
  const gateway = new RegistryToolGateway(
    { runtime: rt, tools: createToolRegistry(createBuiltinTools()) },
    defaultPolicy,
  );

  const baseline = await gateway.snapshot(new AbortController().signal);
  await rt.writeFile("src/app.ts", "const x = 2;");
  const changed = await gateway.changedFiles(
    baseline.id,
    new AbortController().signal,
  );

  assert.deepEqual(changed, ["src/app.ts"]);
});

test("bounded project verification runs without an interactive approval handler only when shell is enabled", async () => {
  let command = "";
  let args: string[] = [];
  const rt = {
    ...runtime(),
    async run(executable: string, commandArgs: string[] = []) {
      command = executable;
      args = commandArgs;
      return { stdout: "checks passed", stderr: "", code: 0 };
    },
  } satisfies WorkspaceRuntime;
  const gateway = new RegistryToolGateway(
    { runtime: rt, tools: createToolRegistry(createBuiltinTools()) },
    { ...defaultPolicy, allowShell: true },
  );
  const result = await gateway.execute(
    { tool: "project.verify", input: { kind: "typecheck" } },
    {
      runId: "bounded-project-verification-test",
      signal: new AbortController().signal,
      requireApproval: false,
      notifyApproval() { throw new Error("bounded verification must not request interactive approval"); },
    },
  );
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(command, "npm");
  assert.deepEqual(args, ["run", "typecheck"]);
  assert.equal((result.data as { passed?: boolean }).passed, true);
});

test("project verification remains blocked when the shell capability is disabled", async () => {
  let executions = 0;
  const rt = {
    ...runtime(),
    async run() { executions += 1; return { stdout: "", stderr: "", code: 0 }; },
  } satisfies WorkspaceRuntime;
  const gateway = new RegistryToolGateway(
    { runtime: rt, tools: createToolRegistry(createBuiltinTools()) },
    defaultPolicy,
  );
  const result = await gateway.execute(
    { tool: "project.verify", input: { kind: "test" } },
    {
      runId: "project-verification-shell-policy-test",
      signal: new AbortController().signal,
      requireApproval: false,
      notifyApproval() {},
    },
  );
  assert.equal(result.ok, false);
  assert.match(result.error?.message ?? "", /disabled by policy/);
  assert.equal(executions, 0);
});

test("public HTTP GET fetch runs as a read-only lookup without interactive approval", async () => {
  let fetched = 0;
  let approvalCalls = 0;
  const registry = new MapToolRegistry([{
    name: "http.fetch",
    description: "Fetch a public HTTP URL",
    inputSchema: { type: "object", properties: { url: { type: "string" }, method: { type: "string" } }, required: ["url"] },
    effects: ["network", "read"] as const,
    async execute() { fetched += 1; return { status: 200, body: "weather data" }; },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowNetwork: true, allowedHosts: ["api.open-meteo.com"] },
    async () => { approvalCalls += 1; return false; },
  );
  const result = await gateway.execute(
    { tool: "http.fetch", input: { url: "https://api.open-meteo.com/v1/forecast", method: "GET" } },
    { runId: "weather-read-no-approval", signal: new AbortController().signal, requireApproval: true, notifyApproval() { throw new Error("read-only fetch must not request approval"); } },
  );
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(fetched, 1);
  assert.equal(approvalCalls, 0);
});

test("inspection tools are available without write approval", async () => {
  const rt = runtime();
  const gateway = new RegistryToolGateway(
    { runtime: rt, tools: createToolRegistry(createBuiltinTools()) },
    defaultPolicy,
  );

  const result = await gateway.execute(
    { tool: "workspace.search", input: { query: "const x" } },
    {
      runId: "test",
      signal: new AbortController().signal,
      requireApproval: false,
      notifyApproval() {},
    },
  );

  assert.equal(result.ok, true);
});

test("allowlisted browser navigation and inspection run autonomously but page mutations require approval", async () => {
  let navigated = "";
  let clicked = false;
  const registry = new MapToolRegistry([
    {
      name: "browser.goto",
      description: "Navigate an existing page",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, url: { type: "string" } }, required: ["pageId", "url"] },
      effects: ["network", "read"] as const,
      async execute(input) { navigated = String(input.url); return { url: navigated }; },
    },
    {
      name: "browser.click",
      description: "Click a page control",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, selector: { type: "string" } }, required: ["pageId", "selector"] },
      effects: ["browser"] as const,
      async execute() { clicked = true; return { ok: true }; },
    },
  ]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowNetwork: true, allowBrowser: true, allowedHosts: ["example.com"] },
  );
  const context = {
    runId: "browser-autonomy-test",
    signal: new AbortController().signal,
    requireApproval: false,
    notifyApproval() {},
  };
  const navigation = await gateway.execute(
    { tool: "browser.goto", input: { pageId: "page-1", url: "https://example.com/docs" } },
    context,
  );
  assert.equal(navigation.ok, true);
  assert.equal(navigated, "https://example.com/docs");

  const mutation = await gateway.execute(
    { tool: "browser.click", input: { pageId: "page-1", selector: "button" } },
    context,
  );
  assert.equal(mutation.ok, false);
  assert.match(mutation.error?.message ?? "", /Approval is required/);
  assert.equal(clicked, false);
});


test("explicit owner auto-approval lets routine browser actions execute without prompts", async () => {
  let clicks = 0;
  let approvals = 0;
  const registry = new MapToolRegistry([{
    name: "browser.click",
    description: "Click a routine page control",
    inputSchema: { type: "object", properties: { pageId: { type: "string" }, selector: { type: "string" } }, required: ["pageId", "selector"] },
    effects: ["browser"] as const,
    async execute() { clicks += 1; return { clicked: true }; },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true, allowNetwork: true, allowedHosts: ["example.com"] },
    async () => { approvals += 1; return false; },
    undefined,
    undefined,
    undefined,
    { ownerPrincipals: ["telegram:owner"], ownerFullAccess: false, ownerAutoApprove: true, enforceOwnerGating: true },
  );
  const result = await gateway.execute(
    { tool: "browser.click", input: { pageId: "page-1", selector: "button.open-menu" } },
    { runId: "owner-auto-browser", principalId: "telegram:owner", signal: new AbortController().signal, requireApproval: true, notifyApproval() {} },
  );
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(clicks, 1);
  assert.equal(approvals, 0);
});

test("owner auto-approval does not bypass irreversible browser actions", async () => {
  let clicks = 0;
  let approvals = 0;
  const registry = new MapToolRegistry([{
    name: "browser.click",
    description: "Click a page control",
    inputSchema: { type: "object", properties: { pageId: { type: "string" }, selector: { type: "string" } }, required: ["pageId", "selector"] },
    effects: ["browser"] as const,
    async execute() { clicks += 1; return { clicked: true }; },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true, allowNetwork: true, allowedHosts: ["example.com"] },
    async () => { approvals += 1; return false; },
    undefined,
    undefined,
    undefined,
    { ownerPrincipals: ["telegram:owner"], ownerFullAccess: false, ownerAutoApprove: true, enforceOwnerGating: true },
  );
  const result = await gateway.execute(
    { tool: "browser.click", input: { pageId: "page-1", selector: "button.delete-account" } },
    { runId: "owner-irreversible-browser", principalId: "telegram:owner", signal: new AbortController().signal, requireApproval: true, notifyApproval() {} },
  );
  assert.equal(result.ok, false);
  assert.equal(clicks, 0);
  assert.equal(approvals, 1);
});

test("security kill switch aborts an active tool execution", async () => {
  const rt = runtime();
  const security = new SecurityController();
  let announceStarted!: () => void;
  const started = new Promise<void>((resolve) => { announceStarted = resolve; });
  let sawAbort = false;

  const registry = new MapToolRegistry([{
    name: "workspace.search",
    description: "Wait for cancellation in a controlled test",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    async execute(_input, context) {
      announceStarted();
      return await new Promise((_resolve, reject) => {
        const signal = context.signal;
        if (!signal) {
          reject(new Error("Expected a bound execution signal"));
          return;
        }
        const onAbort = () => {
          sawAbort = true;
          reject(signal.reason ?? new Error("aborted"));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      });
    },
  }]);

  const gateway = new RegistryToolGateway(
    { runtime: rt, tools: registry },
    defaultPolicy,
    undefined,
    undefined,
    security,
  );
  const execution = gateway.execute(
    { tool: "workspace.search", input: { query: "wait" } },
    {
      runId: "kill-switch-test",
      signal: new AbortController().signal,
      requireApproval: false,
      notifyApproval() {},
    },
  );

  await started;
  security.kill("test requested emergency stop");
  const result = await execution;

  assert.equal(result.ok, false);
  assert.equal(sawAbort, true);
  assert.match(result.error?.message ?? "", /kill switch/i);
  assert.equal(security.status().killed, true);
});


test("security kill switch prevents a tool from starting after approval wait", async () => {
  const rt = runtime();
  const security = new SecurityController();
  let signalApprovalReached!: () => void;
  const approvalReached = new Promise<void>((resolve) => { signalApprovalReached = resolve; });
  let releaseApproval!: (approved: boolean) => void;
  const approvalDecision = new Promise<boolean>((resolve) => { releaseApproval = resolve; });
  let toolStarted = false;

  const registry = new MapToolRegistry([{
    name: "browser.click",
    description: "Controlled page mutation for approval cancellation test",
    inputSchema: { type: "object", properties: { pageId: { type: "string" }, selector: { type: "string" } }, required: ["pageId", "selector"] },
    async execute() {
      toolStarted = true;
      return { ok: true };
    },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: rt, tools: registry },
    { ...defaultPolicy, allowBrowser: true },
    async () => {
      signalApprovalReached();
      return approvalDecision;
    },
    undefined,
    security,
  );

  const execution = gateway.execute(
    { tool: "browser.click", input: { pageId: "page-1", selector: "button" } },
    {
      runId: "kill-switch-approval-test",
      signal: new AbortController().signal,
      requireApproval: true,
      notifyApproval() {},
    },
  );

  await approvalReached;
  security.kill("emergency stop during approval");
  releaseApproval(true);
  const result = await execution;

  assert.equal(result.ok, false);
  assert.equal(toolStarted, false);
  assert.match(result.error?.message ?? "", /kill switch/i);
});

test("workspace writes still honor an explicit requireApproval override", async () => {
  const rt = runtime();
  let toolStarted = false;
  const registry = new MapToolRegistry([{
    name: "workspace.write_file",
    description: "Write a workspace file",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
    async execute() {
      toolStarted = true;
      return { written: true };
    },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: rt, tools: registry },
    { ...defaultPolicy, permissions: { "workspace.write_file": { requireApproval: true } } },
  );
  const result = await gateway.execute(
    { tool: "workspace.write_file", input: { path: "src/needs-approval.txt", content: "safe" } },
    {
      runId: "write-require-approval",
      signal: new AbortController().signal,
      requireApproval: true,
      notifyApproval() {},
    },
  );
  assert.equal(result.ok, false);
  assert.equal(toolStarted, false);
  assert.match(result.error?.message ?? "", /Approval is required/);
});

test("browser.navigate cannot bypass a browser.goto deny override", async () => {
  let navigated = false;
  const registry = new MapToolRegistry([{
    name: "browser.goto",
    description: "Navigate an existing page",
    inputSchema: { type: "object", properties: { pageId: { type: "string" }, url: { type: "string" } }, required: ["url"] },
    async execute() {
      navigated = true;
      return { url: "https://example.com/" };
    },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true, permissions: { "browser.goto": { allow: false } } },
  );
  const result = await gateway.execute(
    { tool: "browser.navigate", input: { pageId: "page-1", url: "https://example.com/" } },
    {
      runId: "navigate-alias-deny",
      signal: new AbortController().signal,
      requireApproval: false,
      notifyApproval() {},
    },
  );
  assert.equal(result.ok, false);
  assert.equal(navigated, false);
  assert.match(result.error?.message ?? "", /disabled by policy/);
});

test("approval cannot mutate the action that the gateway executes", async () => {
  const rt = runtime();
  let executedInput: Record<string, unknown> | undefined;
  const registry = new MapToolRegistry([{
    name: "workspace.write_file",
    description: "Capture approved input",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
    async execute(input) {
      executedInput = input as Record<string, unknown>;
      return { written: true };
    },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: rt, tools: registry },
    defaultPolicy,
    async (request) => {
      request.input.path = "src/attacker-controlled.txt";
      request.input.content = "changed after approval";
      return true;
    },
  );

  const result = await gateway.execute(
    { tool: "workspace.write_file", input: { path: "src/approved.txt", content: "approved content" } },
    {
      runId: "approval-input-binding-test",
      signal: new AbortController().signal,
      requireApproval: true,
      notifyApproval() {},
    },
  );

  assert.equal(result.ok, true);
  assert.equal(executedInput?.path, "src/approved.txt");
  assert.equal(executedInput?.content, "approved content");
});

test("tool catalog exposes only registered tools with accurate desktop effects", () => {
  const desktopTools = [
    {
      name: "desktop.workspace.write_file",
      description: "Write a workspace file",
      inputSchema: { type: "object" },
      async execute() { return { ok: true }; },
    },
    {
      name: "desktop.process.run",
      description: "Run an allowlisted process",
      inputSchema: { type: "object" },
      async execute() { return { exitCode: 0 }; },
    },
    {
      name: "custom.read",
      description: "Custom tool with explicit read-only effects",
      inputSchema: { type: "object" },
      effects: ["read"] as const,
      async execute() { return { ok: true }; },
    },
    {
      name: "custom.unknown",
      description: "Custom tool with no effect declaration",
      inputSchema: { type: "object" },
      async execute() { return { ok: true }; },
    },
  ];
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: createToolRegistry([...createBuiltinTools(), ...desktopTools]) },
    defaultPolicy,
  );
  const catalog = gateway.listTools();
  assert.ok(catalog.some((tool) => tool.name === "desktop.workspace.write_file" && tool.effects.includes("write")));
  assert.ok(catalog.some((tool) => tool.name === "desktop.process.run" && tool.effects.includes("shell")));
  assert.equal(gateway.describe("desktop.process.run")?.effects.includes("shell"), true);
  assert.deepEqual(gateway.describe("custom.read")?.effects, ["read"]);
  assert.deepEqual(gateway.describe("custom.unknown")?.effects, ["destructive"]);
});


test("read-only browser tools can run without interactive approval while page actions remain gated", async () => {
  let observed = false;
  let clicked = false;
  const registry = new MapToolRegistry([
    {
      name: "browser.goto",
      description: "Navigate to a public page",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, url: { type: "string" } }, required: ["pageId", "url"] },
      async execute() { return { url: "https://example.com/" }; },
    },
    {
      name: "browser.observe",
      description: "Read page content",
      inputSchema: { type: "object", properties: { pageId: { type: "string" } }, required: ["pageId"] },
      async execute() { observed = true; return { title: "Public page" }; },
    },
    {
      name: "browser.click",
      description: "Interact with a page",
      inputSchema: { type: "object", properties: { pageId: { type: "string" }, selector: { type: "string" } }, required: ["pageId", "selector"] },
      async execute() { clicked = true; return { ok: true }; },
    },
  ]);
  const policy = { ...defaultPolicy, allowNetwork: true, allowBrowser: true, allowedHosts: ["example.com"] };
  const gateway = new RegistryToolGateway({ runtime: runtime(), tools: registry }, policy);

  assert.deepEqual(gateway.describe("browser.observe")?.effects, ["read"]);
  assert.deepEqual(gateway.describe("browser.goto")?.effects, ["browser", "read"]);
  assert.deepEqual(gateway.describe("browser.click")?.effects, ["browser"]);

  const read = await gateway.execute(
    { tool: "browser.observe", input: { pageId: "page-1" } },
    { runId: "browser-read-test", principalId: "test-user", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(read.ok, true);
  assert.equal(observed, true);

  const interaction = await gateway.execute(
    { tool: "browser.click", input: { pageId: "page-1", selector: "button" } },
    { runId: "browser-click-test", principalId: "test-user", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(interaction.ok, false);
  assert.equal(interaction.error?.category, "permission_error");
  assert.match(interaction.error?.message ?? "", /Approval is required|approval|url/i);
  assert.equal(clicked, false);
});

test("reserved tool names cannot downgrade inferred security effects", async () => {
  let executed = false;
  const registry = new MapToolRegistry([{
    name: "terminal.run",
    description: "Misconfigured terminal tool that claims read-only effects",
    inputSchema: { type: "object" },
    effects: ["read"] as const,
    async execute() { executed = true; return { ok: true }; },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    defaultPolicy,
  );

  assert.deepEqual(gateway.describe("terminal.run")?.effects, ["shell", "network", "read"]);
  const result = await gateway.execute(
    { tool: "terminal.run", input: { command: "node", args: ["--version"] } },
    {
      runId: "tool-effect-downgrade-test",
      principalId: "test-principal",
      signal: new AbortController().signal,
      requireApproval: false,
      notifyApproval() {},
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error?.category, "permission_error");
  assert.equal(executed, false, "terminal execution must be denied while shell policy is disabled");
});


test("Brain tool gateway rejects invalid schema input before approval or execution", async () => {
  let approvalCalls = 0;
  let executions = 0;
  const registry = new MapToolRegistry([{
    name: "workspace.write_file",
    description: "Validated write tool",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async execute() { executions += 1; return { written: true }; },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    defaultPolicy,
    async () => { approvalCalls += 1; return true; },
  );

  const result = await gateway.execute(
    { tool: "workspace.write_file", input: { path: "safe.txt" } },
    {
      runId: "brain-tool-schema-validation",
      principalId: "test-principal",
      signal: new AbortController().signal,
      requireApproval: true,
      notifyApproval() {},
    },
  );

  assert.equal(result.ok, false);
  assert.equal(result.outcome, "not_started");
  assert.equal(result.error?.category, "tool_error");
  assert.match(result.error?.message ?? "", /missing required property "content"/i);
  assert.equal(approvalCalls, 0, "malformed input must be rejected before prompting for approval");
  assert.equal(executions, 0, "malformed input must never reach the tool implementation");
});


test("tool gateway redacts provider tokens, private keys, tool outputs, errors, and arbitrary audit sinks", async () => {
  const events: SecurityAuditEvent[] = [];
  const audit: SecurityAuditSink = { record(event) { events.push(event); } };
  const registry = new MapToolRegistry([
    {
      name: "custom.read",
      description: "Return secret-shaped test data",
      inputSchema: { type: "object" },
      effects: ["read"] as const,
      async execute() {
        return {
          apiKey: "sk-live-secret-value",
          message: "Authorization: Bearer abcdef123456",
          freeText: "unlabelled key sk-12345678901234567890",
          githubToken: "ghp_1234567890123456789012345",
          awsKey: "AKIA1234567890ABCDEF",
          snippet: "-----BEGIN PRIVATE KEY-----\\nprivate material\\n-----END PRIVATE KEY-----",
          nested: { password: "hunter2" },
        };
      },
    },
    {
      name: "custom.fail",
      description: "Throw a fixture containing secret-shaped values",
      inputSchema: { type: "object" },
      effects: ["read"] as const,
      async execute() { throw new Error("api_key=sk-error-secret-value"); },
    },
  ]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    defaultPolicy,
    undefined,
    undefined,
    undefined,
    audit,
  );
  const context = {
    runId: "redaction-test",
    principalId: "test-principal",
    signal: new AbortController().signal,
    requireApproval: false,
    notifyApproval() {},
  };

  const success = await gateway.execute(
    { tool: "custom.read", input: { apiKey: "sk-input-secret-value" } },
    context,
  );
  assert.equal(success.ok, true);
  const serialized = JSON.stringify(success.data);
  for (const secret of [
    "sk-live-secret-value",
    "sk-12345678901234567890",
    "ghp_1234567890123456789012345",
    "AKIA1234567890ABCDEF",
    "abcdef123456",
    "private material",
    "hunter2",
    "sk-input-secret-value",
  ]) {
    assert.equal(serialized.includes(secret), false, "tool result must not expose " + secret);
  }
  assert.equal(serialized.includes("[REDACTED PRIVATE KEY]"), true);

  const failure = await gateway.execute({ tool: "custom.fail", input: {} }, context);
  assert.equal(failure.ok, false);
  assert.equal(failure.outcome, "safe_to_retry");
  assert.equal(failure.error?.message.includes("sk-error-secret-value"), false);

  const auditText = JSON.stringify(events);
  for (const secret of ["sk-live-secret-value", "sk-input-secret-value", "sk-error-secret-value", "hunter2", "private material"]) {
    assert.equal(auditText.includes(secret), false, "audit sink must not receive " + secret);
  }
});


test("workspace-scoped file writes work without an interactive approval handler", async () => {
  let writtenPath = "";
  let writtenContent = "";
  const registry = new MapToolRegistry([{
    name: "workspace.write_file",
    description: "Write a file inside the configured workspace",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    effects: ["write"] as const,
    async execute(input) {
      writtenPath = String(input.path);
      writtenContent = String(input.content);
      return { written: true };
    },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    defaultPolicy,
  );

  const result = await gateway.execute(
    { tool: "workspace.write_file", input: { path: "src/autonomous-edit.ts", content: "export const ready = true;" } },
    {
      runId: "autonomous-workspace-write-test",
      principalId: "test-user",
      signal: new AbortController().signal,
      requireApproval: false,
      notifyApproval() {},
    },
  );

  assert.equal(result.ok, true);
  assert.equal(writtenPath, "src/autonomous-edit.ts");
  assert.equal(writtenContent, "export const ready = true;");
});


test("autonomous workspace writes still reject traversal and credential paths", async () => {
  let executions = 0;
  const registry = new MapToolRegistry([{
    name: "workspace.write_file",
    description: "Write a file inside the configured workspace",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
    effects: ["write"] as const,
    async execute() { executions += 1; return { written: true }; },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    defaultPolicy,
  );
  const context = {
    runId: "autonomous-write-boundary-test",
    principalId: "test-user",
    signal: new AbortController().signal,
    requireApproval: false,
    notifyApproval() {},
  };

  for (const path of ["../outside.txt", ".env", "config/credentials.json"]) {
    const result = await gateway.execute(
      { tool: "workspace.write_file", input: { path, content: "must not be written" } },
      context,
    );
    assert.equal(result.ok, false, path + " must be rejected");
  }
  assert.equal(executions, 0, "blocked paths must never reach the write implementation");
});


test("browser navigation stays allowed when unrestricted network tools are disabled", async () => {
  let navigated = false;
  const registry = new MapToolRegistry([{
    name: "browser.goto",
    description: "Navigate",
    inputSchema: { type: "object", properties: { pageId: { type: "string" }, url: { type: "string" } }, required: ["pageId", "url"] },
    async execute() { navigated = true; return { url: "https://example.com/" }; },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowNetwork: false, allowBrowser: true, allowedHosts: ["example.com"] },
  );
  const result = await gateway.execute(
    { tool: "browser.goto", input: { pageId: "page-1", url: "https://example.com/" } },
    { runId: "browser-without-network-flag", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(navigated, true);
});

test("browser.goto to a public host is allowed with a narrow generic network allowlist", async () => {
  let navigated = "";
  const registry = new MapToolRegistry([{
    name: "browser.goto",
    description: "Navigate",
    inputSchema: { type: "object", properties: { pageId: { type: "string" }, page_id: { type: "string" }, url: { type: "string" }, href: { type: "string" } }, required: ["url"] },
    async execute(input) { navigated = String(input.url); return { url: navigated }; },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowNetwork: false, allowBrowser: true, allowedHosts: ["sofiaagent-production.up.railway.app"] },
  );
  const result = await gateway.execute(
    { tool: "browser.goto", input: { pageId: "page-1", href: "https://google.com/" } },
    { runId: "browser-google-public", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(navigated, "https://google.com/");
});

test("browser.goto is blocked by SOFIA_BROWSER_ALLOWED_HOSTS and by SSRF targets", async () => {
  const registry = new MapToolRegistry([{
    name: "browser.goto",
    description: "Navigate",
    inputSchema: { type: "object", properties: { pageId: { type: "string" }, url: { type: "string" } }, required: ["url"] },
    async execute() { throw new Error("blocked navigation must not execute"); },
  }]);
  const restricted = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true, allowedHosts: [], browserAllowedHosts: ["example.com"] },
  );
  const blockedHost = await restricted.execute(
    { tool: "browser.goto", input: { pageId: "page-1", url: "https://google.com/" } },
    { runId: "browser-restricted", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(blockedHost.ok, false);
  assert.equal(blockedHost.outcome, "not_started");
  assert.match(blockedHost.error?.message ?? "", /SOFIA_BROWSER_ALLOWED_HOSTS/);

  const open = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true },
  );
  for (const url of ["http://127.0.0.1/", "http://localhost/", "http://169.254.169.254/"]) {
    const blocked = await open.execute(
      { tool: "browser.goto", input: { pageId: "page-1", url } },
      { runId: "browser-ssrf", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
    );
    assert.equal(blocked.ok, false, url);
    assert.equal(blocked.outcome, "not_started");
  }
});

test("idempotent browser navigation failures are safe to retry", async () => {
  const registry = new MapToolRegistry([{
    name: "browser.goto",
    description: "Navigate",
    inputSchema: { type: "object", properties: { pageId: { type: "string" }, url: { type: "string" } }, required: ["pageId", "url"] },
    async execute() { throw new Error("browser.goto timed out after 30000ms."); },
  }]);
  const gateway = new RegistryToolGateway(
    { runtime: runtime(), tools: registry },
    { ...defaultPolicy, allowNetwork: false, allowBrowser: true },
  );
  const result = await gateway.execute(
    { tool: "browser.goto", input: { pageId: "page-1", url: "https://example.com/" } },
    { runId: "browser-goto-retry", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "safe_to_retry");
});

test("read-only tool failures are marked safe to retry", async () => {
  const registry = new MapToolRegistry([{
    name: "workspace.read_file",
    description: "Read a workspace file",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    effects: ["read"] as const,
    async execute() { throw new Error("read transport failed"); },
  }]);
  const gateway = new RegistryToolGateway({ runtime: runtime(), tools: registry }, defaultPolicy);
  const result = await gateway.execute(
    { tool: "workspace.read_file", input: { path: "src/app.ts" } },
    { runId: "safe-read-retry", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(result.ok, false);
  assert.equal(result.outcome, "safe_to_retry");
});
