import assert from "node:assert/strict";
import test from "node:test";
import { RegistryToolGateway } from "./registry-tool-gateway.js";
import { createSofiaBrain } from "./executor.js";
import { createToolRegistry } from "../tools/registry.js";
import { createBuiltinTools } from "../tools/builtin.js";
import { createBrowserTools } from "../browser/tools.js";
import { defaultPolicy } from "../security/policy.js";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import type { BrainReasoner } from "./types.js";
import type { BrowserPage, BrowserRuntime, BrowserSession } from "../browser/runtime.js";

function workspaceRuntime(): WorkspaceRuntime {
  return {
    platform: "linux",
    async cwd() { return "/workspace"; },
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles() { return []; },
    async search() { return []; },
    async run() { return { stdout: "", stderr: "", code: 0 }; },
    async git() { return { stdout: "", stderr: "", code: 0 }; },
  };
}

function browserRuntime(): BrowserRuntime {
  let pageCounter = 0;
  const makePage = (id: string): BrowserPage => {
    let currentUrl = "about:blank";
    return {
      id,
      url: async () => currentUrl,
      title: async () => "Example Domain",
      content: async () => "<html></html>",
      goto: async (url: string) => { currentUrl = url; },
      click: async () => {},
      type: async () => {},
      select: async () => {},
      scroll: async () => {},
      wait: async () => {},
      press: async () => {},
      back: async () => {},
      forward: async () => {},
      reload: async () => {},
      screenshot: async () => "",
      close: async () => {},
    };
  };
  return {
    launch: async () => ({
      id: "session-1",
      newPage: async () => makePage("page-" + (++pageCounter)),
      close: async () => {},
    } satisfies BrowserSession),
  };
}

function unusedReasoner(): BrainReasoner {
  return {
    async prepare() {
      throw new Error("Brain tool-name contract tests supply understanding and plan.");
    },
  };
}

test("every Brain-advertised tool name resolves in the Tool Gateway and registry", () => {
  const registry = createToolRegistry([
    ...createBuiltinTools(),
    ...createBrowserTools(browserRuntime()),
  ]);
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true },
  );
  const advertised = gateway.listTools();
  assert.ok(advertised.some((tool) => tool.name === "browser.navigate"));
  assert.ok(advertised.some((tool) => tool.name === "browser.goto"));
  for (const tool of advertised) {
    assert.ok(registry.get(tool.name), "registry missing advertised tool " + tool.name);
    assert.ok(gateway.describe(tool.name), "gateway cannot describe advertised tool " + tool.name);
  }
  assert.equal(registry.get("browser.navigate")?.name, "browser.navigate");
  assert.deepEqual(gateway.describe("browser.navigate")?.effects, ["browser", "read"]);
});

test("browser.navigate remains resolvable when only browser.goto is registered", () => {
  const browserTools = createBrowserTools(browserRuntime()).filter((tool) => tool.name !== "browser.navigate");
  const registry = createToolRegistry([...createBuiltinTools(), ...browserTools]);
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true },
  );
  assert.ok(gateway.listTools().some((tool) => tool.name === "browser.navigate"));
  assert.ok(registry.get("browser.navigate"));
  assert.ok(gateway.describe("browser.navigate"));
});

test("browser.open accepts a url through the real Tool Gateway", async () => {
  const registry = createToolRegistry([
    ...createBuiltinTools(),
    ...createBrowserTools(browserRuntime()),
  ]);
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true, allowedHosts: ["sofiaagent-production.up.railway.app"] },
  );
  const opened = await gateway.execute(
    { tool: "browser.open", input: { url: "https://google.com/" } },
    { runId: "open-with-url", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(opened.ok, true, opened.error?.message);
  assert.equal((opened.data as { url?: string }).url, "https://google.com/");
});

test("Brain can execute a plan that names browser.navigate through the real Tool Gateway", async () => {
  const registry = createToolRegistry([
    ...createBuiltinTools(),
    ...createBrowserTools(browserRuntime()),
  ]);
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true },
  );
  const opened = await gateway.execute(
    { tool: "browser.open", input: {} },
    { runId: "navigate-contract", signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(opened.ok, true, opened.error?.message);
  const pageId = (opened.data as { pageId: string }).pageId;
  const target = "https://example.com/";

  const brain = createSofiaBrain({
    dependencies: {
      reasoner: unusedReasoner(),
      tools: gateway,
      allowShell: false,
      allowNetwork: false,
      onRunSnapshot() {},
    },
    limits: { maxSteps: 4, maxToolCalls: 10, maxReplans: 1, maxModelCalls: 2, maxTokens: 1000, maxContextTokens: 500, maxOutputTokens: 100, timeoutMs: 5000 },
  });
  const report = await brain.run({
    task: "Open the example website",
    understanding: {
      objective: "Open the example website",
      constraints: [],
      assumptions: [],
      requiredCapabilities: ["browser"],
      requiredTools: ["browser.navigate"],
      risk: "low",
      successCriteria: ["The browser is on example.com"],
      ambiguities: [],
    },
    plan: {
      strategy: "initial",
      reason: "Navigate with the historical browser.navigate name.",
      steps: [{
        id: "goto-example",
        objective: "Open example.com",
        dependencies: [],
        call: { tool: "browser.navigate", input: { page_id: pageId, url: target } },
      }],
    },
    acceptanceCriteria: [{
      id: "page-open",
      description: "The browser is on example.com",
      probe: { tool: "browser.observe", input: { page_id: pageId } },
      evaluate(data) {
        return {
          passed: !!data && typeof data === "object" && (data as { url?: string }).url === target,
          detail: "Browser URL matches requested destination.",
        };
      },
    }],
  });
  assert.equal(report.completed, true, report.summary);
});
