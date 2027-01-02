import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  DEFAULT_BRAIN_TIMEOUT_MS,
  DEFAULT_CONTEXT_TOKENS,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  UNLIMITED_TOKENS,
  anthropicMaxTokens,
  brainContextTokens,
  brainOutputTokens,
  brainTimeoutMs,
  packingOutputHeadroom,
  providerTimeoutMs,
  routeContextWindow,
  routeOutputCap,
  runTokenBudget,
} from "./inference-limits.js";
import { createInternalRoute } from "./model-route-adapter.js";
import type { ModelProvider, ModelRoute } from "../models/types.js";

const names = [
  "SOFIA_BRAIN_MAX_OUTPUT_TOKENS",
  "SOFIA_BRAIN_MAX_TOKENS",
  "SOFIA_BRAIN_MAX_CONTEXT_TOKENS",
  "SOFIA_BRAIN_TIMEOUT_MS",
  "SOFIA_MODEL_TIMEOUT_MS",
  "SOFIA_ANTHROPIC_MAX_TOKENS",
  "SOFIA_FAST_MAX_OUTPUT",
  "SOFIA_FAST_CONTEXT",
];
const original = new Map(names.map((name) => [name, process.env[name]]));

afterEach(() => {
  for (const name of names) {
    const value = original.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test("default inference limits leave output and run tokens uncapped", () => {
  for (const name of names) delete process.env[name];
  assert.equal(routeOutputCap("fast"), undefined);
  assert.equal(brainOutputTokens(), 0);
  assert.equal(runTokenBudget(), UNLIMITED_TOKENS);
  assert.equal(brainContextTokens(), DEFAULT_CONTEXT_TOKENS);
  assert.equal(routeContextWindow("fast"), DEFAULT_CONTEXT_TOKENS);
  assert.equal(providerTimeoutMs(), DEFAULT_PROVIDER_TIMEOUT_MS);
  assert.equal(brainTimeoutMs(), DEFAULT_BRAIN_TIMEOUT_MS);
  assert.equal(anthropicMaxTokens(), DEFAULT_ANTHROPIC_MAX_TOKENS);
  assert.ok(DEFAULT_PROVIDER_TIMEOUT_MS >= 300_000);
  assert.ok(DEFAULT_BRAIN_TIMEOUT_MS >= 900_000);
  assert.ok(DEFAULT_BRAIN_TIMEOUT_MS > 300_000, "Brain runs must outlast the default five-minute chat approval wait");
});

test("explicit environment values restore optional output and budget caps", () => {
  process.env.SOFIA_BRAIN_MAX_OUTPUT_TOKENS = "2048";
  process.env.SOFIA_FAST_MAX_OUTPUT = "1024";
  process.env.SOFIA_BRAIN_MAX_TOKENS = "60000";
  process.env.SOFIA_BRAIN_MAX_CONTEXT_TOKENS = "16000";
  process.env.SOFIA_MODEL_TIMEOUT_MS = "45000";
  process.env.SOFIA_ANTHROPIC_MAX_TOKENS = "8192";
  assert.equal(routeOutputCap("fast"), 1024);
  assert.equal(brainOutputTokens(), 2048);
  assert.equal(runTokenBudget(), 60_000);
  assert.equal(brainContextTokens(), 16_000);
  assert.equal(providerTimeoutMs(), 45_000);
  assert.equal(anthropicMaxTokens(), 8192);
  assert.equal(anthropicMaxTokens(512), 512);
});

test("internal routes omit output caps unless configured", () => {
  for (const name of names) delete process.env[name];
  const route: ModelRoute = {
    id: "fast",
    capabilities: ["fast"],
    costWeight: 1,
    latencyWeight: 1,
    qualityWeight: 1,
    healthy: true,
  };
  const internal = createInternalRoute({
    modelProvider: { async generate() { return { text: "{}", usage: { inputTokens: 1, outputTokens: 1 } }; } } as unknown as ModelProvider,
    route,
  });
  assert.equal(internal.maxOutputTokens, 0);
  assert.equal(internal.contextWindow, DEFAULT_CONTEXT_TOKENS);
  assert.equal(packingOutputHeadroom(undefined, internal.contextWindow) < internal.contextWindow, true);
});
