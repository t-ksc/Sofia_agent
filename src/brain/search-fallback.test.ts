import assert from "node:assert/strict";
import test from "node:test";
import { createSofiaBrain } from "./executor.js";
import { RegistryToolGateway } from "./registry-tool-gateway.js";
import { createToolRegistry } from "../tools/registry.js";
import { createBrowserTools } from "../browser/tools.js";
import { defaultPolicy } from "../security/policy.js";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import type { BrainReasoner } from "./types.js";
import type { BrowserPage, BrowserRuntime, BrowserSession } from "../browser/runtime.js";
import { ChatApprovalBroker } from "../integrations/messaging/chat-approval.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("sofia-fallback-shot"),
]);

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

function pageFor(router: (url: string) => { url: string; title: string; content: string }): BrowserPage {
  let current = { url: "about:blank", title: "", content: "" };
  return {
    id: "page-fallback",
    url: async () => current.url,
    title: async () => current.title,
    content: async () => current.content,
    goto: async (url) => { current = router(url); },
    click: async () => {},
    clickTarget: async (target) => {
      if (target.text && /accept all|reject all|ยอมรับทั้งหมด/i.test(target.text) && /consent\.google/i.test(current.url)) {
        current = router("https://www.google.com/search?q=weather+in+Rayong");
      }
    },
    type: async () => {},
    fill: async () => {},
    select: async () => {},
    scroll: async () => {},
    wait: async () => {},
    press: async () => { current = router(current.url.includes("google") ? "https://www.google.com/search?q=weather+in+Rayong" : current.url); },
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    screenshot: async () => PNG.toString("base64"),
    close: async () => {},
    state: async () => ({ url: current.url, title: current.title, text: current.content, elements: [current.content] }),
  };
}

function runtimeFor(page: BrowserPage): BrowserRuntime {
  return {
    launch: async () => ({
      id: "session-fallback",
      newPage: async () => page,
      close: async () => {},
      pages: () => [page],
    } satisfies BrowserSession),
  };
}

async function runSearch(page: BrowserPage, task: string) {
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
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime(), tools: createToolRegistry(createBrowserTools(runtimeFor(page))) },
    { ...defaultPolicy, allowBrowser: true, allowShell: false },
    approvals.handler,
  );
  const reasoner: BrainReasoner = { async prepare() { throw new Error("plan is supplied"); } };
  const brain = createSofiaBrain({
    dependencies: { reasoner, tools: gateway, allowShell: false, allowNetwork: false },
    limits: { maxSteps: 8, maxToolCalls: 20, maxReplans: 1, maxModelCalls: 2, maxTokens: 1000, maxContextTokens: 800, maxOutputTokens: 200, timeoutMs: 12_000 },
  });
  return brain.run({
    task,
    principalId: "discord:owner",
    understanding: {
      objective: task,
      constraints: [],
      assumptions: [],
      requiredCapabilities: ["browser"],
      requiredTools: ["browser.open", "browser.search", "browser.observe"],
      risk: "low",
      successCriteria: ["results visible"],
      ambiguities: [],
    },
    plan: {
      strategy: "initial",
      reason: "Search on the requested engine first.",
      steps: [
        { id: "open-google", objective: "Open Google", dependencies: [], call: { tool: "browser.open", input: { url: "https://www.google.com/" } } },
        { id: "search", objective: "Search", dependencies: ["open-google"], call: { tool: "browser.search", input: { query: "weather in Rayong" } } },
      ],
    },
  }).finally(() => approvals.shutdown());
}

test("Google sorry page falls back to another engine and answers with weather facts", async () => {
  const page = pageFor((url) => {
    if (/google\.com\/sorry|google\.com\/search|google\.com\/?$/.test(url) || url === "https://www.google.com/") {
      if (url === "https://www.google.com/") return { url, title: "Google", content: "Google" };
      return {
        url: "https://www.google.com/sorry/index?continue=https://www.google.com/search?q=weather+in+Rayong",
        title: "Sorry",
        content: "Our systems have detected unusual traffic from your computer network.",
      };
    }
    if (url.includes("duckduckgo.com")) {
      return { url, title: "weather in Rayong", content: "Rayong 32C Partly cloudy. Humidity 70%." };
    }
    return { url, title: "blocked", content: "unusual traffic captcha verify you are human" };
  });
  const report = await runSearch(page, "เปิด Google แล้วค้นหาอากาศที่ระยอง");
  assert.equal(report.completed, true, report.summary);
  assert.match(report.summary, /32C/);
  assert.doesNotMatch(report.summary, /google\.com\/sorry|unusual traffic/i);
});

test("Google consent wall is dismissed and search continues", async () => {
  const page = pageFor((url) => {
    if (url.includes("consent.google.com") || url === "https://www.google.com/") {
      return { url: "https://consent.google.com/m?continue=https://www.google.com/", title: "Before you continue to Google", content: "Accept all Reject all" };
    }
    if (url.includes("google.com/search")) {
      return { url, title: "weather in Rayong", content: "Rayong 30C Clear" };
    }
    return { url, title: "Google", content: "Google" };
  });
  const report = await runSearch(page, "open Google and search weather in Rayong");
  assert.equal(report.completed, true, report.summary);
  assert.match(report.summary, /30C|Rayong/);
  assert.doesNotMatch(report.summary, /consent\.google|Before you continue/i);
});

test("all-blocked search reports the challenge instead of treating it as the result", async () => {
  const page = pageFor((url) => ({
    url: url.includes("google") ? "https://www.google.com/sorry/index" : url,
    title: "Just a moment...",
    content: "Our systems have detected unusual traffic. Please verify you are human. g-recaptcha",
  }));
  const report = await runSearch(page, "เปิด Google แล้วค้นหาอากาศที่ระยอง");
  assert.equal(report.completed, true, report.summary);
  assert.match(report.summary, /แคปต์ชา|CAPTCHA|บอท|bot-check/i);
  assert.doesNotMatch(report.summary, /31C|32C/);
  assert.match(report.summary, /duckduckgo|bing|brave|yahoo|tmd|Tried|ลองแล้ว/i);
});
