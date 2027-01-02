import assert from "node:assert/strict";
import test from "node:test";
import { createSofiaBrain } from "./executor.js";
import { RegistryToolGateway } from "./registry-tool-gateway.js";
import { createToolRegistry } from "../tools/registry.js";
import { createBrowserTools } from "../browser/tools.js";
import { defaultPolicy } from "../security/policy.js";
import { browserScreenshotStore } from "../browser/screenshot-store.js";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import type { BrainReasoner } from "./types.js";
import type { BrowserPage, BrowserRuntime, BrowserSession } from "../browser/runtime.js";
import { fallbackAnswerFromObservations } from "./action-answer.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("sofia-weather-shot"),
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

test("fallback answers keep extracted weather facts and a source URL", () => {
  const answer = fallbackAnswerFromObservations({
    task: "อากาศที่ระยองเป็นอย่างไร",
    observations: [{
      stepId: "observe",
      tool: "browser.observe",
      ok: true,
      evidenceId: "e1",
      preview: '{"url":"https://www.google.com/search?q=weather+rayong","title":"weather rayong","content":"Rayong 31C Partly cloudy"}',
      truncated: false,
    }],
  });
  assert.match(answer, /31C/);
  assert.match(answer, /google.com\/search/);
  assert.match(answer, /จากหน้า/);
  assert.doesNotMatch(answer, /Task completed/);
});

test("browser job synthesizes a Thai answer from observations and captures a screenshot", async () => {
  let currentUrl = "https://www.google.com/search?q=weather+in+Rayong";
  const page: BrowserPage = {
    id: "page-weather",
    url: async () => currentUrl,
    title: async () => "weather in Rayong",
    content: async () => "Rayong 31C Partly cloudy. Source weather panel.",
    goto: async (url) => { currentUrl = url; },
    click: async () => {},
    type: async () => {},
    fill: async () => {},
    select: async () => {},
    scroll: async () => {},
    wait: async () => {},
    press: async () => {},
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    screenshot: async () => PNG.toString("base64"),
    close: async () => {},
    state: async () => ({ url: currentUrl, title: "weather in Rayong", text: "Rayong 31C", elements: ["Rayong 31C"] }),
  };
  const runtime: BrowserRuntime = {
    launch: async () => ({
      id: "session-weather",
      newPage: async () => page,
      close: async () => {},
      pages: () => [page],
    } satisfies BrowserSession),
  };
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime(), tools: createToolRegistry(createBrowserTools(runtime)) },
    { ...defaultPolicy, allowBrowser: true, allowShell: false },
  );
  const reasoner: BrainReasoner = {
    async prepare(request) {
      const parsed = JSON.parse(request) as { phase?: string };
      const value = parsed.phase === "respond"
        ? { response: "ที่ระยองตอนนี้อุณหภูมิ 31C อากาศมีเมฆบางส่วน แหล่งที่มา: https://www.google.com/search?q=weather+in+Rayong" }
        : {};
      return {
        inputTokens: 8,
        async invoke() { return { value, usage: { inputTokens: 8, outputTokens: 16 } }; },
      };
    },
  };
  const brain = createSofiaBrain({
    dependencies: { reasoner, tools: gateway, allowShell: false, allowNetwork: false },
    limits: { maxSteps: 6, maxToolCalls: 12, maxReplans: 1, maxModelCalls: 4, maxTokens: 1000, maxContextTokens: 800, maxOutputTokens: 200, timeoutMs: 8000 },
  });
  const report = await brain.run({
    task: "เปิด Google แล้วค้นหาอากาศที่ระยอง",
    principalId: "discord:owner",
    understanding: {
      objective: "ค้นหาอากาศที่ระยอง",
      constraints: [],
      assumptions: [],
      requiredCapabilities: ["browser"],
      requiredTools: ["browser.open", "browser.observe"],
      risk: "low",
      successCriteria: ["เห็นผลอากาศ"],
      ambiguities: [],
    },
    plan: {
      strategy: "initial",
      reason: "Open the search page and read it.",
      steps: [
        { id: "open-search", objective: "Open results", dependencies: [], call: { tool: "browser.open", input: { url: currentUrl } } },
      ],
    },
  });
  assert.equal(report.completed, true, report.summary);
  assert.match(report.summary, /31C/);
  assert.match(report.summary, /ระยอง|Rayong/);
  assert.doesNotMatch(report.summary, /Task completed/);
  const shot = browserScreenshotStore.take(brain.runId, "discord:owner");
  assert.ok(shot);
  assert.equal(shot?.bytes.includes(Buffer.from("sofia-weather-shot")), true);
});
