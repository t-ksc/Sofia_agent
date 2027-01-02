import assert from "node:assert/strict";
import test from "node:test";
import { createSofiaBrain } from "./executor.js";
import type { BrainReasoner } from "./types.js";
import type { ToolGateway } from "./types.js";
import { encodePngRgba } from "../media/png.js";
import { VISION_UNAVAILABLE_MESSAGE } from "../media/types.js";
import { estimatePromptTokensUpperBound } from "./model-route-adapter.js";

const PNG = encodePngRgba({
  width: 1,
  height: 1,
  data: Buffer.from([12, 34, 56, 255]),
});

const tools: ToolGateway = {
  describe() { return undefined; },
  async execute() { return { ok: false, data: null, evidenceId: "none", error: { category: "tool_error", message: "unused" } }; },
  async snapshot() { return { id: "s", revision: "1", evidenceId: "e" }; },
  async changedFiles() { return []; },
  async checkpoint() { return { id: "c", revision: "1" }; },
  async rollback() { return []; },
};

test("chat images are attached to understand and respond vision calls", async () => {
  const seen: Array<{ phase: string; images: number }> = [];
  const reasoner: BrainReasoner = {
    async prepare(request, options) {
      const parsed = JSON.parse(request) as { phase?: string };
      seen.push({ phase: parsed.phase ?? "", images: options.images?.length ?? 0 });
      const value = parsed.phase === "respond"
        ? { response: "ในภาพมีป้ายราคา 199 บาท" }
        : { mode: "conversation", response: "ในภาพมีป้ายราคา 199 บาท", objective: "read image", constraints: [], assumptions: [], requiredCapabilities: ["vision"], requiredTools: [], risk: "low", successCriteria: ["read"], ambiguities: [] };
      return { inputTokens: 12, async invoke() { return { value, usage: { inputTokens: 12, outputTokens: 8 } }; } };
    },
  };
  const brain = createSofiaBrain({
    dependencies: { reasoner, tools, allowShell: false, allowNetwork: false },
    limits: { maxSteps: 4, maxToolCalls: 4, maxReplans: 1, maxModelCalls: 6, maxTokens: 1000, maxContextTokens: 8000, maxOutputTokens: 2000, timeoutMs: 8000 },
  });
  const report = await brain.run({
    task: "อ่านข้อความในภาพนี้",
    images: [{ mediaType: "image/png", base64: PNG.toString("base64") }],
  });
  assert.equal(report.completed, true);
  assert.match(report.summary, /199/);
  assert.ok(seen.some((item) => item.phase === "understand" && item.images === 1));
});

test("vision route failure replies honestly and does not pretend to see the image", async () => {
  const reasoner: BrainReasoner = {
    async prepare() {
      throw new Error("no_eligible_route route_rejections:capabilities=1");
    },
  };
  const brain = createSofiaBrain({
    dependencies: { reasoner, tools, allowShell: false, allowNetwork: false },
    limits: { maxSteps: 4, maxToolCalls: 4, maxReplans: 1, maxModelCalls: 6, maxTokens: 1000, maxContextTokens: 8000, maxOutputTokens: 2000, timeoutMs: 8000 },
  });
  const report = await brain.run({
    task: "what is in this picture?",
    images: [{ mediaType: "image/png", base64: PNG.toString("base64") }],
  });
  assert.equal(report.summary, VISION_UNAVAILABLE_MESSAGE);
});

test("token estimates ignore raw image base64 length", () => {
  const estimate = estimatePromptTokensUpperBound({
    task: "look",
    images: [{ mediaType: "image/png", base64: "A".repeat(50_000) }],
  });
  assert.ok(estimate < 5_000);
});
