import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { createSofiaBrain } from "./executor.js";
import { RegistryToolGateway } from "./registry-tool-gateway.js";
import { createToolRegistry } from "../tools/registry.js";
import { createBrowserTools } from "../browser/tools.js";
import { defaultPolicy } from "../security/policy.js";
import { COOKIE_BANNER_BUTTON_TEXTS, isSparsePageText, isVisualTask, looksLikeCookieBanner } from "../browser/challenge.js";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import type { BrainReasoner } from "./types.js";
import type { BrowserPage, BrowserRuntime, BrowserSession } from "../browser/runtime.js";

function crc32(buffer: Buffer): number {
  let crc = ~0;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}
function mapPng(): Buffer {
  const width = 80;
  const height = 60;
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3);
    for (let x = 0; x < width; x += 1) {
      const red = y > 25 && y < 32;
      row[1 + x * 3] = red ? 220 : 240;
      row[2 + x * 3] = red ? 30 : 240;
      row[3 + x * 3] = red ? 30 : 240;
    }
    rows.push(row);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const workspaceRuntime: WorkspaceRuntime = {
  platform: "linux",
  async cwd() { return "/workspace"; },
  async readFile() { return ""; },
  async writeFile() {},
  async listFiles() { return []; },
  async search() { return []; },
  async run() { return { stdout: "", stderr: "", code: 0 }; },
  async git() { return { stdout: "", stderr: "", code: 0 }; },
};

test("cookie banner detection and visual task detection", () => {
  assert.equal(looksLikeCookieBanner("เว็บไซต์นี้ใช้คุกกี้เพื่อพัฒนาประสบการณ์ ยอมรับ"), true);
  assert.equal(looksLikeCookieBanner("Rayong 31C partly cloudy"), false);
  assert.equal(isSparsePageText("เราใช้คุกกี้ นโยบายความเป็นส่วนตัว ยอมรับ ปฏิเสธ"), true);
  assert.equal(isVisualTask("เช็คสภาพจราจรในตัวเมืองระยอง"), true);
  assert.equal(isVisualTask("traffic in Rayong"), true);
  assert.equal(isVisualTask("สรุปบทความนี้"), false);
  for (const label of ["ยอมรับ", "ตกลง", "Accept", "I agree", "Close"]) assert.ok(COOKIE_BANNER_BUTTON_TEXTS.includes(label as never));
});

test("browser.observe dismisses a cookie/privacy notice and returns the page content", async () => {
  let dismissed = false;
  const dismissCalls: string[][] = [];
  const page: BrowserPage = {
    id: "page-longdo",
    url: async () => "https://traffic.longdo.com/",
    title: async () => "Longdo Traffic",
    content: async () => "",
    goto: async () => {},
    click: async () => {},
    type: async () => {},
    select: async () => {},
    scroll: async () => {},
    wait: async () => {},
    press: async () => {},
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    screenshot: async () => mapPng().toString("base64"),
    close: async () => {},
    state: async () => dismissed
      ? { url: "https://traffic.longdo.com/", title: "Longdo Traffic", text: "สภาพจราจร ถนนสุขุมวิท รถติดมาก ถนนราษฎร์บำรุง คล่องตัว", elements: [] }
      : { url: "https://traffic.longdo.com/", title: "Longdo Traffic", text: "เว็บไซต์นี้ใช้คุกกี้เพื่อปรับปรุงประสบการณ์การใช้งาน นโยบายความเป็นส่วนตัว ยอมรับ", elements: [] },
    dismissConsent: async (labels) => {
      dismissCalls.push([...labels]);
      dismissed = true;
      return "ยอมรับ";
    },
  };
  const runtime: BrowserRuntime = {
    launch: async () => ({ id: "s", newPage: async () => page, close: async () => {}, pages: () => [page] } satisfies BrowserSession),
  };
  const tools = createBrowserTools(runtime);
  await tools.find((tool) => tool.name === "browser.open")!.execute({ url: "https://traffic.longdo.com/" }, { runtime: workspaceRuntime, signal: new AbortController().signal } as never);
  const observed = await tools.find((tool) => tool.name === "browser.observe")!.execute({}, { runtime: workspaceRuntime, signal: new AbortController().signal } as never) as { content: string };
  assert.ok(dismissCalls.length >= 1);
  assert.ok(dismissCalls[0]!.includes("ยอมรับ"));
  assert.match(observed.content, /ถนนสุขุมวิท/);
  assert.doesNotMatch(observed.content, /ใช้คุกกี้/);
});

test("traffic task sends the screenshot to a vision route and answers from the visual description", async () => {
  const url = "https://www.google.com/maps/@12.6814,101.2816,14z/data=!5m1!1e1";
  const page: BrowserPage = {
    id: "page-maps",
    url: async () => url,
    title: async () => "Google Maps",
    content: async () => "",
    goto: async () => {},
    click: async () => {},
    type: async () => {},
    select: async () => {},
    scroll: async () => {},
    wait: async () => {},
    press: async () => {},
    back: async () => {},
    forward: async () => {},
    reload: async () => {},
    screenshot: async () => mapPng().toString("base64"),
    close: async () => {},
    state: async () => ({ url, title: "Google Maps", text: "เมนู ค้นหา เส้นทาง บันทึกแล้ว", elements: [] }),
  };
  const runtime: BrowserRuntime = {
    launch: async () => ({ id: "s", newPage: async () => page, close: async () => {}, pages: () => [page] } satisfies BrowserSession),
  };
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime, tools: createToolRegistry(createBrowserTools(runtime)) },
    { ...defaultPolicy, allowBrowser: true, allowShell: false },
  );
  const visionCalls: Array<{ images: number; request: string }> = [];
  let respondRequest = "";
  const reasoner: BrainReasoner = {
    async prepare(request, options) {
      const parsed = JSON.parse(request) as { phase?: string };
      if (options.images?.length) visionCalls.push({ images: options.images.length, request });
      if (parsed.phase === "respond" && !options.images?.length) respondRequest = request;
      const value = options.images?.length
        ? { response: "ถนนสุขุมวิทในตัวเมืองระยองเป็นสีแดง รถติดมาก ส่วนถนนสายรองเป็นสีเขียว" }
        : parsed.phase === "plan"
          ? { strategy: "initial", reason: "open map", steps: [{ id: "open", objective: "open map", dependencies: [], call: { tool: "browser.open", input: { url } } }] }
          : parsed.phase === "respond"
            ? { response: "จากการดูภาพหน้าจอ Google Maps ถนนสุขุมวิทในตัวเมืองระยองเป็นสีแดง รถติดมาก " + url }
            : { mode: "action", objective: "ดูจราจร", constraints: [], assumptions: [], requiredCapabilities: ["tool-use"], requiredTools: ["browser.open"], risk: "low", successCriteria: ["บอกสภาพจราจร"], ambiguities: [] };
      return { inputTokens: 8, async invoke() { return { value, usage: { inputTokens: 8, outputTokens: 16 } }; } };
    },
  };
  const brain = createSofiaBrain({
    dependencies: { reasoner, tools: gateway, allowShell: false, allowNetwork: false },
    limits: { maxSteps: 6, maxToolCalls: 12, maxReplans: 1, maxModelCalls: 8, maxTokens: 1000, maxContextTokens: 8000, maxOutputTokens: 2000, timeoutMs: 8000 },
  });
  const report = await brain.run({ task: "เช็คสภาพจราจรในตัวเมืองระยอง", principalId: "discord:owner" });
  assert.equal(visionCalls.length, 1, "one vision call with the screenshot");
  assert.match(respondRequest, /สีแดง รถติดมาก/);
  assert.match(report.summary, /สีแดง/);
});

test("browser follow-up answer synthesis receives the previous conversation context", async () => {
  const url = "https://www.google.com/search?q=weather+rayong";
  const page: BrowserPage = {
    id: "page-weather",
    url: async () => url,
    title: async () => "weather rayong",
    content: async () => "Rayong tomorrow 30C",
    goto: async () => {},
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
    state: async () => ({ url, title: "weather rayong", text: "Rayong tomorrow 30C forecast for tomorrow in Rayong province Thailand", elements: [] }),
  };
  const runtime: BrowserRuntime = {
    launch: async () => ({ id: "s", newPage: async () => page, close: async () => {}, pages: () => [page] } satisfies BrowserSession),
  };
  const gateway = new RegistryToolGateway(
    { runtime: workspaceRuntime, tools: createToolRegistry(createBrowserTools(runtime)) },
    { ...defaultPolicy, allowBrowser: true, allowShell: false },
  );
  let respondRequest = "";
  const reasoner: BrainReasoner = {
    async prepare(request) {
      const parsed = JSON.parse(request) as { phase?: string };
      if (parsed.phase === "respond") respondRequest = request;
      const value = parsed.phase === "plan"
        ? { strategy: "initial", reason: "open", steps: [{ id: "open", objective: "open", dependencies: [], call: { tool: "browser.open", input: { url } } }] }
        : parsed.phase === "respond"
          ? { response: "พรุ่งนี้ที่ระยอง 30C" }
          : { mode: "action", objective: "อากาศพรุ่งนี้", constraints: [], assumptions: [], requiredCapabilities: ["tool-use"], requiredTools: ["browser.open"], risk: "low", successCriteria: ["ตอบ"], ambiguities: [] };
      return { inputTokens: 8, async invoke() { return { value, usage: { inputTokens: 8, outputTokens: 16 } }; } };
    },
  };
  const brain = createSofiaBrain({
    dependencies: { reasoner, tools: gateway, allowShell: false, allowNetwork: false },
    limits: { maxSteps: 6, maxToolCalls: 12, maxReplans: 1, maxModelCalls: 8, maxTokens: 1000, maxContextTokens: 8000, maxOutputTokens: 2000, timeoutMs: 8000 },
  });
  await brain.run({
    task: "แล้วพรุ่งนี้ล่ะ",
    principalId: "discord:owner",
    context: "Conversation memory follows.\nuser: สภาพอากาศระยองล่าสุด\nassistant: ระยองวันนี้ 32.4°C",
  });
  assert.match(respondRequest, /สภาพอากาศระยองล่าสุด/);
});
