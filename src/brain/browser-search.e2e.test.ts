import assert from "node:assert/strict";
import test from "node:test";
import { createSofiaBrain } from "./executor.js";
import { RegistryToolGateway } from "./registry-tool-gateway.js";
import { createToolRegistry } from "../tools/registry.js";
import { createBuiltinTools } from "../tools/builtin.js";
import { createBrowserTools } from "../browser/tools.js";
import { defaultPolicy } from "../security/policy.js";
import { ChatApprovalBroker } from "../integrations/messaging/chat-approval.js";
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

test("open Google, search weather in Rayong, and read results with template pageIds", async () => {
  let currentUrl = "about:blank";
  let content = "Google";
  const page: BrowserPage = {
    id: "page-live",
    url: async () => currentUrl,
    title: async () => currentUrl.includes("search") ? "weather in Rayong" : "Google",
    content: async () => content,
    goto: async (url) => {
      currentUrl = url;
      content = url.includes("google") ? "Google search" : content;
    },
    click: async () => {
      currentUrl = "https://www.google.com/search?q=weather+in+Rayong";
      content = "Weather in Rayong 31C";
      throw new Error("browser.click timed out after 10000ms.");
    },
    type: async (_selector, text) => { content = "typed " + text; },
    fill: async (_selector, text) => { content = "typed " + text; },
    select: async () => {},
    scroll: async () => {},
    wait: async () => {},
    press: async () => {
      currentUrl = "https://www.google.com/search?q=weather+in+Rayong";
      content = "Weather in Rayong 31C";
    },
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    screenshot: async () => "",
    close: async () => {},
    state: async () => ({ url: currentUrl, title: "Google", text: content, elements: [content] }),
  };
  const runtime: BrowserRuntime = {
    launch: async () => ({
      id: "session-live",
      newPage: async () => page,
      close: async () => {},
      pages: () => [page],
    } satisfies BrowserSession),
  };

  const approvals = new ChatApprovalBroker({
    timeoutMs: 200,
    autoApproveMode: "owner",
    ownerPrincipals: ["discord:owner"],
  });
  approvals.bindTarget({
    platform: "discord",
    userId: "owner",
    channelId: "channel-1",
    principalId: "discord:owner",
  });

  const registry = createToolRegistry([
    ...createBuiltinTools(),
    ...createBrowserTools(runtime),
  ]);
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime(), tools: registry },
    { ...defaultPolicy, allowBrowser: true, allowShell: false },
    approvals.handler,
  );

  const reasoner: BrainReasoner = {
    async prepare() {
      throw new Error("plan is supplied");
    },
  };

  const brain = createSofiaBrain({
    dependencies: {
      reasoner,
      tools: gateway,
      allowShell: false,
      allowNetwork: false,
      onRunSnapshot() {},
    },
    limits: { maxSteps: 8, maxToolCalls: 16, maxReplans: 1, maxModelCalls: 2, maxTokens: 1000, maxContextTokens: 500, maxOutputTokens: 100, timeoutMs: 8000 },
  });

  const report = await brain.run({
    task: "open Google and search weather in Rayong",
    principalId: "discord:owner",
    understanding: {
      objective: "Search weather in Rayong",
      constraints: [],
      assumptions: [],
      requiredCapabilities: ["browser"],
      requiredTools: ["browser.goto", "browser.search", "browser.observe"],
      risk: "low",
      successCriteria: ["Weather results are visible"],
      ambiguities: [],
    },
    plan: {
      strategy: "initial",
      reason: "Open Google, search, then read results.",
      steps: [
        { id: "open-google-search-url", objective: "Open Google", dependencies: [], call: { tool: "browser.open", input: { url: "https://www.google.com/" } } },
        { id: "search-weather-rayong", objective: "Search weather", dependencies: ["open-google-search-url"], call: { tool: "browser.search", input: { pageId: "{{steps.open-google-search-url.pageId}}", query: "weather in Rayong" } } },
        { id: "submit-rayong-weather-search", objective: "Submit search", dependencies: ["search-weather-rayong"], call: { tool: "browser.click", input: { pageId: "$steps.search-weather-rayong.pageId", selector: "input[name=btnK]" } } },
        { id: "read-weather-results", objective: "Read results", dependencies: ["submit-rayong-weather-search"], call: { tool: "browser.observe", input: { pageId: "{{steps.search-weather-rayong.pageId}}" } } },
      ],
    },
    acceptanceCriteria: [{
      id: "weather-visible",
      description: "Weather results are visible",
      probe: { tool: "browser.observe", input: { pageId: "steps.read-weather-results.pageId" } },
      evaluate(data) {
        const value = data && typeof data === "object" ? data as { url?: string; content?: string } : {};
        return {
          passed: String(value.url ?? "").includes("search") && /Rayong|31C|Weather/i.test(String(value.content ?? "")),
          detail: "Weather results were read from the search page.",
        };
      },
    }],
  });

  approvals.shutdown();
  assert.equal(report.completed, true, report.summary);
  assert.match(report.summary, /Rayong|31C|Weather/i);
  assert.doesNotMatch(report.summary, /^Task completed/i);
  assert.equal(report.verification.some((item) => item.criterionId.startsWith("project-")), false);
});
