import assert from "node:assert/strict";
import test from "node:test";
import { createInternalRoute, estimatePromptTokensUpperBound } from "./model-route-adapter.js";
import type { ModelProvider, ModelRoute } from "../models/types.js";
import { TokenBudget } from "./token-budget.js";
import { MeteredProviderError, TokenAwareGateway, type InferenceRequest } from "./token-aware-gateway.js";

test("route context estimate does not count UTF-8 bytes as tokens for Thai", () => {
  const value = { task: "สวัสดี" };
  const estimate = estimatePromptTokensUpperBound(value);
  const serialized = JSON.stringify(value);
  const characters = Array.from(serialized);
  const nonAscii = characters.filter((character) => character.codePointAt(0)! > 0x7f).length;
  const ascii = characters.length - nonAscii;
  assert.equal(estimate, Math.ceil(ascii / 3) + nonAscii);
  assert.ok(estimate < new TextEncoder().encode(serialized).byteLength);
});

test("route context estimate remains bounded for long mixed-language prompts", () => {
  const value = { task: "ช่วยตรวจระบบ Sofia Agent " + "ภาษาไทย English ".repeat(500) };
  const estimate = estimatePromptTokensUpperBound(value);
  assert.ok(Number.isSafeInteger(estimate));
  assert.ok(estimate > 1_000);
  assert.ok(estimate < 20_000);
});

test("internal route admits Thai prompt by estimated tokens rather than UTF-8 bytes", () => {
  const modelRoute: ModelRoute = {
    id: "test-route",
    capabilities: ["reasoning", "long-context"],
    costWeight: 1,
    latencyWeight: 1,
    qualityWeight: 1,
    healthy: true,
  };
  const provider = {
    async generate() {
      return { text: "{}", usage: { inputTokens: 10, outputTokens: 1 } };
    },
  } as unknown as ModelProvider;
  const internal = createInternalRoute({ modelProvider: provider, route: modelRoute });
  const prompt = {
    core: {
      instructions: "ตอบเป็น JSON เท่านั้น",
      task: "สวัสดี ช่วยตอบคำถามนี้",
      acceptanceCriteria: [],
      state: { phase: "understand" },
      toolSchemas: [],
    },
    evidence: [],
  };
  const prepared = internal.prepare(prompt);
  assert.ok(prepared.inputTokensUpperBound > 0);
  assert.ok(prepared.inputTokensUpperBound < new TextEncoder().encode(JSON.stringify({
    task: prompt.core.task,
    kind: "analysis",
    step: 1,
    context: JSON.stringify({
      phase: "understand",
      instructions: prompt.core.instructions,
      acceptanceCriteria: [],
      state: prompt.core.state,
      evidence: [],
    }),
    tools: [],
  })).byteLength);
});

test("gateway accepts a Thai context that only appeared oversized as UTF-8 bytes", async () => {
  const budget = new TokenBudget(
    { maxTokens: 20_000, maxCostNanoUsd: 1_000_000n, maxCalls: 5, maxInFlight: 1 },
    [{
      key: "test-route",
      limit: { maxTokens: 20_000, maxCostNanoUsd: 1_000_000n, maxCalls: 5, maxInFlight: 1 },
      price: { inputNanoUsdPerToken: 1n, outputNanoUsdPerToken: 1n },
    }],
  );
  const modelRoute: ModelRoute = {
    id: "test-route", capabilities: ["reasoning"], costWeight: 1, latencyWeight: 1, qualityWeight: 1, healthy: true,
  };
  let providerCalls = 0;
  const provider = {
    async generate() {
      providerCalls += 1;
      return {
        text: JSON.stringify({ objective: "ตอบแล้ว", constraints: [], assumptions: [], requiredCapabilities: [], requiredTools: [], risk: "low", successCriteria: [], ambiguities: [] }),
        usage: { inputTokens: 8_000, outputTokens: 40 },
      };
    },
  } as unknown as ModelProvider;
  const route = createInternalRoute({ modelProvider: provider, route: modelRoute });
  const gateway = new TokenAwareGateway(budget, [route]);
  const request: InferenceRequest = {
    phase: "understand", minimumQualityTier: 1, requiredCapabilities: [],
    core: {
      instructions: "Return one JSON object.",
      task: "ช่วยตอบคำถามนี้",
      acceptanceCriteria: [],
      state: { phase: "understand", referenceContext: "ข้อมูลภาษาไทย".repeat(700) },
      toolSchemas: [],
    },
    evidence: [],
  };
  const result = await gateway.generate(request);
  assert.equal((result as { objective: string }).objective, "ตอบแล้ว");
  assert.equal(providerCalls, 1);
});

test("internal route extracts a valid JSON object after provider reasoning and Markdown fences", async () => {
  const modelRoute: ModelRoute = {
    id: "wrapped-json-route",
    capabilities: ["reasoning"],
    costWeight: 1,
    latencyWeight: 1,
    qualityWeight: 1,
    healthy: true,
  };
  const provider = {
    async generate() {
      const fence = String.fromCharCode(96).repeat(3);
      return {
        text: 'Analysis example: {not valid JSON}\n' + fence + 'json\n{"objective":"open website","constraints":[]}\n' + fence,
        usage: { inputTokens: 12, outputTokens: 8 },
      };
    },
  } as unknown as ModelProvider;
  const route = createInternalRoute({ modelProvider: provider, route: modelRoute });
  const prepared = route.prepare({
    core: {
      instructions: "Return JSON",
      task: "Open a website",
      acceptanceCriteria: [],
      state: { phase: "plan" },
      toolSchemas: [],
    },
    evidence: [],
  });
  const result = await prepared.invoke({
    signal: AbortSignal.timeout(5_000),
    maxOutputTokens: 256,
    requestId: "test-wrapped-json",
    maxAttempts: 1,
  });
  assert.deepEqual(result.value, { objective: "open website", constraints: [] });
});

test("internal route classifies length-limited JSON as recoverable truncated output", async () => {
  const modelRoute: ModelRoute = {
    id: "truncated-json-route",
    capabilities: ["reasoning"],
    costWeight: 1,
    latencyWeight: 1,
    qualityWeight: 1,
    healthy: true,
  };
  const provider = {
    async generate() {
      return {
        text: '{"objective":"unfinished',
        finishReason: "length",
        usage: { inputTokens: 10, outputTokens: 256 },
      };
    },
  } as unknown as ModelProvider;
  const route = createInternalRoute({ modelProvider: provider, route: modelRoute });
  const prepared = route.prepare({
    core: {
      instructions: "Return JSON",
      task: "Open a website",
      acceptanceCriteria: [],
      state: { phase: "plan" },
      toolSchemas: [],
    },
    evidence: [],
  });
  await assert.rejects(
    prepared.invoke({
      signal: AbortSignal.timeout(5_000),
      maxOutputTokens: 256,
      requestId: "test-truncated-json",
      maxAttempts: 1,
    }),
    (error: unknown) => error instanceof MeteredProviderError && error.safeReason === "provider_output_truncated",
  );
});

test("Brain gateway falls back to a different approved route after malformed JSON", async () => {
  const makeRoute = (id: string): ModelRoute => ({
    id,
    capabilities: ["reasoning"],
    costWeight: 1,
    latencyWeight: 1,
    qualityWeight: 1,
    healthy: true,
  });
  const calls: string[] = [];
  const provider = {
    async generate(_request: unknown, route: ModelRoute) {
      calls.push(route.id);
      return route.id === "primary-json"
        ? { text: "{not-json", usage: { inputTokens: 10, outputTokens: 5 } }
        : {
            text: JSON.stringify({ objective: "fallback succeeded", constraints: [] }),
            usage: { inputTokens: 12, outputTokens: 6 },
          };
    },
  } as unknown as ModelProvider;
  const primary = createInternalRoute({ modelProvider: provider, route: makeRoute("primary-json") });
  const fallback = createInternalRoute({ modelProvider: provider, route: makeRoute("fallback-json") });
  const budget = new TokenBudget(
    { maxTokens: 20_000, maxCostNanoUsd: 1_000_000n, maxCalls: 8, maxInFlight: 1 },
    ["primary-json", "fallback-json"].map((key) => ({
      key,
      limit: { maxTokens: 10_000, maxCostNanoUsd: 500_000n, maxCalls: 6, maxInFlight: 1 },
      price: { inputNanoUsdPerToken: 1n, outputNanoUsdPerToken: 1n },
    })),
  );
  const gateway = new TokenAwareGateway(budget, [primary, fallback]);
  const result = await gateway.generate({
    phase: "understand",
    minimumQualityTier: 1,
    requiredCapabilities: [],
    core: {
      instructions: "Return one JSON object.",
      task: "Open a website",
      acceptanceCriteria: [],
      state: { phase: "understand" },
      toolSchemas: [],
    },
    evidence: [],
  });

  assert.equal((result as { objective: string }).objective, "fallback succeeded");
  assert.equal(calls[0], "primary-json");
  assert.equal(calls.at(-1), "fallback-json");
  assert.ok(calls.filter((id) => id === "primary-json").length >= 1);
  assert.equal(budget.snapshot().stopped, false);
  assert.equal(budget.snapshot().unmeteredCalls, 0);
});

const adapterRoute: ModelRoute = {
  id: "fixture-route",
  capabilities: ["reasoning"],
  costWeight: 1,
  latencyWeight: 1,
  qualityWeight: 1,
  healthy: true,
};

async function invokeAdapter(response: {
  text: string;
  finishReason?: string;
  toolCalls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
}) {
  const provider = {
    async generate() {
      return { ...response, usage: { inputTokens: 9, outputTokens: 4 } };
    },
  } as unknown as ModelProvider;
  const route = createInternalRoute({ modelProvider: provider, route: adapterRoute });
  const prepared = route.prepare({
    core: {
      instructions: "Return JSON",
      task: "Open a website",
      acceptanceCriteria: [],
      state: { phase: "plan" },
      toolSchemas: [],
    },
    evidence: [],
  });
  return prepared.invoke({
    signal: AbortSignal.timeout(5_000),
    maxOutputTokens: 256,
    requestId: "fixture",
    maxAttempts: 1,
  });
}

test("internal route accepts valid structured JSON", async () => {
  const result = await invokeAdapter({
    text: JSON.stringify({ strategy: "initial", reason: "open", steps: [] }),
  });
  assert.deepEqual(result.value, { strategy: "initial", reason: "open", steps: [] });
});

test("internal route accepts wrapped JSON after prose and fences", async () => {
  const fence = String.fromCharCode(96).repeat(3);
  const result = await invokeAdapter({
    text: "Reasoning first.\n" + fence + "json\n{\"objective\":\"open website\",\"risk\":\"low\"}\n" + fence,
  });
  assert.deepEqual(result.value, { objective: "open website", risk: "low" });
});

test("internal route classifies non-JSON output as provider_invalid_response", async () => {
  await assert.rejects(
    invokeAdapter({ text: "I cannot produce JSON for this request." }),
    (error: unknown) => error instanceof MeteredProviderError && error.safeReason === "provider_invalid_response",
  );
});

test("internal route refuses truncated nested JSON instead of salvaging an inner object", async () => {
  await assert.rejects(
    invokeAdapter({ text: '{"objective":"open website","meta":{"ok":true}' }),
    (error: unknown) => error instanceof MeteredProviderError && error.safeReason === "provider_output_truncated",
  );
});

test("internal route normalizes a single Brain-shaped native tool call", async () => {
  const result = await invokeAdapter({
    text: "",
    toolCalls: [{
      id: "call-1",
      name: "submit_plan",
      input: { strategy: "initial", reason: "native", steps: [{ id: "one" }] },
    }],
  });
  assert.deepEqual(result.value, { strategy: "initial", reason: "native", steps: [{ id: "one" }] });
});

test("internal route does not treat a native browser.navigate call as Brain JSON", async () => {
  await assert.rejects(
    invokeAdapter({
      text: "",
      toolCalls: [{
        id: "call-nav",
        name: "browser.navigate",
        input: { pageId: "page-1", url: "https://example.com/" },
      }],
    }),
    (error: unknown) => error instanceof MeteredProviderError && error.safeReason === "provider_invalid_response",
  );
});

test("internal route prefers valid JSON text over native tool calls", async () => {
  const result = await invokeAdapter({
    text: JSON.stringify({ objective: "from text", risk: "low" }),
    toolCalls: [{
      id: "call-nav",
      name: "browser.navigate",
      input: { pageId: "page-1", url: "https://example.com/" },
    }],
  });
  assert.deepEqual(result.value, { objective: "from text", risk: "low" });
});

test("internal route preserves provider authentication failures", async () => {
  const provider = {
    async generate() {
      throw new Error("Model gateway request failed (401): type=invalid_api_key");
    },
  } as unknown as ModelProvider;
  const route = createInternalRoute({ modelProvider: provider, route: adapterRoute });
  const prepared = route.prepare({
    core: {
      instructions: "Return JSON",
      task: "Open a website",
      acceptanceCriteria: [],
      state: { phase: "plan" },
      toolSchemas: [],
    },
    evidence: [],
  });
  await assert.rejects(
    prepared.invoke({
      signal: AbortSignal.timeout(5_000),
      maxOutputTokens: 256,
      requestId: "auth-failure",
      maxAttempts: 1,
    }),
    /Model gateway request failed \(401\)/,
  );
});
