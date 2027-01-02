import assert from "node:assert/strict";
import test from "node:test";

import { TokenBudget } from "./token-budget.js";
import {
  GatewayError,
  MeteredProviderError,
  TokenAwareGateway,
  type InferenceRequest,
  type InternalRoute,
  type ProviderReply,
} from "./token-aware-gateway.js";

function request(): InferenceRequest {
  return {
    phase: "plan",
    minimumQualityTier: 1,
    requiredCapabilities: ["structured-output"],
    core: {
      instructions: "Return JSON only.",
      task: "Create a plan.",
      acceptanceCriteria: [],
      state: {},
      toolSchemas: [],
    },
    evidence: [],
  };
}

function route(invoke: () => Promise<ProviderReply>): InternalRoute {
  return {
    id: "test-route",
    budgetKey: "test",
    qualityTier: 1,
    capabilities: ["structured-output"],
    contextWindow: 2_000,
    maxOutputTokens: 50,
    hardOutputCap: true,
    prepare() {
      return {
        inputTokensUpperBound: 13,
        invoke,
      };
    },
  };
}

function makeBudget(maxTokens = 1_000) {
  return new TokenBudget(
    {
      maxTokens,
      maxCostNanoUsd: 1_000_000n,
      maxCalls: 10,
      maxInFlight: 1,
    },
    [
      {
        key: "test",
        limit: {
          maxTokens,
          maxCostNanoUsd: 1_000_000n,
          maxCalls: 10,
          maxInFlight: 1,
        },
        price: {
          inputNanoUsdPerToken: 1n,
          outputNanoUsdPerToken: 2n,
        },
      },
    ],
  );
}

test("gateway admits Thai short-chat understanding prompts with a bounded tool catalog", async () => {
  const budget = makeBudget(10_000);
  let calls = 0;
  const understandingRequest = {
    ...request(),
    phase: "understand" as const,
    core: {
      ...request().core,
      task: "โซเฟีย",
    },
  };
  const configuredRoute: InternalRoute = {
    ...route(async () => {
      calls += 1;
      return {
        value: { objective: "Respond to the user", constraints: [], assumptions: [], requiredCapabilities: [], requiredTools: [], risk: "low", successCriteria: ["Reply in Thai"], ambiguities: [] },
        usage: { inputTokens: 5_600, outputTokens: 80 },
        finishReason: "complete",
      };
    }),
    contextWindow: 32_000,
    maxOutputTokens: 1_000,
    prepare() {
      return {
        // UTF-8 byte upper bound for the Thai task plus compact tool metadata.
        inputTokensUpperBound: 5_600,
        invoke: async () => {
          calls += 1;
          return {
            value: { objective: "Respond to the user" },
            usage: { inputTokens: 5_600, outputTokens: 80 },
            finishReason: "complete" as const,
          };
        },
      };
    },
  };
  const gateway = new TokenAwareGateway(budget, [configuredRoute]);
  const value = await gateway.generate(understandingRequest);
  assert.deepEqual(value, { objective: "Respond to the user" });
  assert.equal(calls, 1);
  assert.equal(budget.snapshot().calls, 1);
});

test("gateway meters actual provider usage exactly once", async () => {
  const budget = makeBudget();
  let calls = 0;

  const gateway = new TokenAwareGateway(
    budget,
    [
      route(async () => {
        calls += 1;
        return {
          value: { steps: [] },
          usage: { inputTokens: 13, outputTokens: 7 },
          finishReason: "complete",
        };
      }),
    ],
  );

  const value = await gateway.generate(request());

  assert.deepEqual(value, { steps: [] });
  assert.equal(calls, 1);
  assert.equal(budget.snapshot().chargedTokens, 20);
  assert.equal(budget.snapshot().reservedTokens, 0);
});

test("gateway retries incomplete provider output on the same route without a smaller cap", async () => {
  const budget = makeBudget();
  let calls = 0;
  const seenCaps: number[] = [];

  const gateway = new TokenAwareGateway(
    budget,
    [
      {
        ...route(async () => {
          calls += 1;
          return {
            value: { partial: true },
            usage: { inputTokens: 10, outputTokens: 5 },
            finishReason: "length",
          };
        }),
        prepare() {
          return {
            inputTokensUpperBound: 13,
            invoke: async ({ maxOutputTokens }) => {
              calls += 1;
              seenCaps.push(maxOutputTokens);
              return {
                value: { partial: true },
                usage: { inputTokens: 10, outputTokens: 5 },
                finishReason: "length" as const,
              };
            },
          };
        },
      },
    ],
  );

  await assert.rejects(
    gateway.generate(request()),
    (error: unknown) =>
      error instanceof GatewayError && error.code === "model_call_failed",
  );

  assert.equal(calls, 3);
  assert.deepEqual(seenCaps, [50, 0, 0]);
  assert.equal(budget.snapshot().chargedTokens, 45);
});

test("gateway stops when provider usage exceeds the reserved cap", async () => {
  const budget = makeBudget();

  const gateway = new TokenAwareGateway(
    budget,
    [
      route(async () => ({
        value: { ok: true },
        usage: { inputTokens: 10, outputTokens: 51 },
        finishReason: "complete",
      })),
    ],
  );

  await assert.rejects(
    gateway.generate(request()),
    (error: unknown) =>
      error instanceof GatewayError && error.code === "provider_cap_exceeded",
  );

  assert.equal(budget.snapshot().stopped, true);
});


test("gateway releases reserved budget and propagates caller cancellation", async () => {
  const budget = makeBudget();
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const controller = new AbortController();
  const gateway = new TokenAwareGateway(budget, [
    route(async () => {
      started();
      return new Promise<ProviderReply>(() => undefined);
    }),
  ], 5_000);

  const pending = gateway.generate(request(), controller.signal);
  await entered;
  controller.abort();
  await assert.rejects(pending, (error: unknown) =>
    error instanceof GatewayError && error.code === "cancelled_or_timed_out");
  assert.equal(budget.snapshot().reservedTokens, 0);
  assert.equal(budget.snapshot().inFlight, 0);
  assert.equal(budget.snapshot().stopped, true);
});

test("gateway degrades to the closest route when no route satisfies every capability", async () => {
  const budget = makeBudget();
  const incapable = route(async () => ({
    value: { degraded: true },
    usage: { inputTokens: 1, outputTokens: 1 },
    finishReason: "complete",
  }));
  const gateway = new TokenAwareGateway(budget, [{
    ...incapable,
    capabilities: ["text"],
  }]);

  assert.deepEqual(await gateway.generate(request()), { degraded: true });
  assert.equal(budget.snapshot().calls, 1);
});


test("gateway still explains route rejection reasons when no route can run", async () => {
  const budget = makeBudget();
  const gateway = new TokenAwareGateway(budget, []);

  await assert.rejects(gateway.generate(request()), (error: unknown) => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.code, "no_eligible_route");
    assert.equal(error.message, "no_eligible_route: no_routes_configured");
    return true;
  });
  assert.equal(budget.snapshot().calls, 0);
});

test("gateway degrades the live four-route capability split instead of failing the job", async () => {
  const budget = new TokenBudget(
    { maxTokens: 10_000, maxCostNanoUsd: 1_000_000n, maxCalls: 10, maxInFlight: 1 },
    ["fast", "coding", "reasoning", "vision"].map((key) => ({
      key,
      limit: { maxTokens: 10_000, maxCostNanoUsd: 1_000_000n, maxCalls: 10, maxInFlight: 1 },
      price: { inputNanoUsdPerToken: 1n, outputNanoUsdPerToken: 1n },
    })),
  );
  const make = (id: string, capabilities: string[], qualityTier: number): InternalRoute => ({
    ...route(async () => ({
      value: { route: id },
      usage: { inputTokens: 4, outputTokens: 2 },
      finishReason: "complete",
    })),
    id,
    budgetKey: id,
    capabilities,
    qualityTier,
  });
  const gateway = new TokenAwareGateway(budget, [
    make("fast", ["fast"], 1),
    make("coding", ["coding", "tool-use", "reasoning"], 2),
    make("reasoning", ["reasoning", "long-context"], 3),
    make("vision", ["vision", "reasoning"], 3),
  ]);

  const result = await gateway.generate({
    ...request(),
    requiredCapabilities: ["fast", "reasoning"],
  });
  assert.equal(typeof result, "object");
  assert.equal(budget.snapshot().calls, 1);
});


test("gateway preserves a safe provider status category without leaking response details", async () => {
  const budget = makeBudget();
  const gateway = new TokenAwareGateway(
    budget,
    [route(async () => {
      throw new Error("Model gateway request failed (402): private response with api_key=secret-value");
    })],
  );

  await assert.rejects(gateway.generate(request()), (error: unknown) => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.code, "model_call_failed");
    assert.equal(error.message, "model_call_failed: provider_http_402_billing_or_credits");
    assert.doesNotMatch(error.message, /secret-value|private response/);
    return true;
  });
});

test("gateway classifies unknown provider errors without exposing their messages", async () => {
  const budget = makeBudget();
  const gateway = new TokenAwareGateway(
    budget,
    [route(async () => {
      throw new Error("Authorization header contained private-token");
    })],
  );

  await assert.rejects(gateway.generate(request()), (error: unknown) => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.message, "model_call_failed: provider_error");
    assert.doesNotMatch(error.message, /private-token/);
    return true;
  });
});

test("gateway preserves bounded allowlisted provider type/code diagnostics only", async () => {
  const budget = makeBudget();
  const gateway = new TokenAwareGateway(budget, [route(async () => {
    throw new Error("Model gateway request failed (400): type=invalid_request_error code=json_mode_requires_json");
  })]);
  await assert.rejects(gateway.generate(request()), (error: unknown) => {
    assert.ok(error instanceof GatewayError);
    assert.equal(error.message, "model_call_failed: provider_http_400_bad_request_type=invalid_request_error_code=json_mode_requires_json");
    assert.ok(error.message.length <= 300);
    assert.doesNotMatch(error.message, /Authorization|api.?key|user message/i);
    return true;
  });
});


for (const [message, expected] of [
  ["Model gateway returned no usable content (finish_reason=end_turn).", "provider_empty_content_finish_end_turn"],
  ["Model gateway returned no usable content (finish_reason=STOP).", "provider_empty_content_finish_stop"],
  ["Model gateway returned a refusal response.", "provider_refusal"],
  ["Provider did not return token usage", "provider_missing_usage"],
  ["Model provider fast temporarily unavailable.", "provider_circuit_open"],
  ["Model provider fast recovery probe already in progress.", "provider_circuit_open"],
  ["invalid arguments for tool call workspace.write_file.", "provider_bad_tool_args"],
  ["provider_thinking_only_output", "provider_thinking_only_output"],
] as const) {
  test(`gateway safely classifies ${expected}`, async () => {
    const gateway = new TokenAwareGateway(makeBudget(), [route(async () => { throw new Error(message); })]);
    await assert.rejects(gateway.generate(request()), (error: unknown) =>
      error instanceof GatewayError && error.message === `model_call_failed: ${expected}`);
  });
}


test("gateway retries a route after its temporary failure cooldown", async () => {
  const budget = makeBudget();
  let calls = 0;
  let shouldFail = true;
  const gateway = new TokenAwareGateway(
    budget,
    [route(async () => {
      calls += 1;
      if (shouldFail) throw new MeteredProviderError({ inputTokens: 2, outputTokens: 1 });
      return {
        value: { recovered: true },
        usage: { inputTokens: 2, outputTokens: 2 },
        finishReason: "complete",
      };
    })],
    5_000,
    5,
  );

  await assert.rejects(gateway.generate(request()));
  await assert.rejects(gateway.generate(request()));
  await assert.rejects(
    gateway.generate(request()),
    (error: unknown) => {
      assert.ok(error instanceof GatewayError);
      assert.equal(error.code, "no_eligible_route");
      assert.equal(error.message, "no_eligible_route: route_rejections:circuitOpen=1");
      return true;
    },
  );
  assert.equal(calls, 2);

  await new Promise((resolve) => setTimeout(resolve, 15));
  shouldFail = false;
  assert.deepEqual(await gateway.generate(request()), { recovered: true });
  assert.equal(calls, 3);
});


test("gateway falls back once to another eligible route after malformed structured output", async () => {
  const budget = new TokenBudget(
    { maxTokens: 10_000, maxCostNanoUsd: 1_000_000n, maxCalls: 10, maxInFlight: 1 },
    ["primary", "fallback"].map((key) => ({
      key,
      limit: { maxTokens: 10_000, maxCostNanoUsd: 1_000_000n, maxCalls: 10, maxInFlight: 1 },
      price: { inputNanoUsdPerToken: 1n, outputNanoUsdPerToken: 1n },
    })),
  );
  let primaryCalls = 0;
  let fallbackCalls = 0;
  const primary: InternalRoute = {
    ...route(async () => {
      primaryCalls += 1;
      throw new MeteredProviderError({ inputTokens: 13, outputTokens: 7 }, "provider_invalid_response");
    }),
    id: "primary",
    budgetKey: "primary",
  };
  const fallback: InternalRoute = {
    ...route(async () => {
      fallbackCalls += 1;
      return {
        value: { strategy: "continue safely", steps: [] },
        usage: { inputTokens: 13, outputTokens: 7 },
        finishReason: "complete",
      };
    }),
    id: "fallback",
    budgetKey: "fallback",
  };
  const gateway = new TokenAwareGateway(budget, [primary, fallback]);
  const result = await gateway.generate(request());

  assert.deepEqual(result, { strategy: "continue safely", steps: [] });
  assert.equal(primaryCalls, 1);
  assert.equal(fallbackCalls, 1);
  assert.equal(budget.snapshot().calls, 2);
  assert.equal(budget.snapshot().reservedTokens, 0);
});

test("gateway recovers empty length output by retrying the same route", async () => {
  const budget = makeBudget(10_000);
  let calls = 0;
  const gateway = new TokenAwareGateway(budget, [{
    ...route(async () => {
      throw new Error("unused");
    }),
    maxOutputTokens: 0,
    contextWindow: 8_000,
    prepare() {
      return {
        inputTokensUpperBound: 13,
        invoke: async () => {
          calls += 1;
          if (calls === 1) {
            throw new MeteredProviderError(
              { inputTokens: 13, outputTokens: 8 },
              "provider_empty_content_finish_length",
            );
          }
          return {
            value: { recovered: true },
            usage: { inputTokens: 13, outputTokens: 40 },
            finishReason: "complete" as const,
          };
        },
      };
    },
  }]);

  assert.deepEqual(await gateway.generate(request()), { recovered: true });
  assert.equal(calls, 2);
});

test("gateway keeps a normal complete response on the first call", async () => {
  const budget = makeBudget();
  let calls = 0;
  const gateway = new TokenAwareGateway(budget, [
    route(async () => {
      calls += 1;
      return { value: { ok: true }, usage: { inputTokens: 4, outputTokens: 2 }, finishReason: "complete" };
    }),
  ]);
  assert.deepEqual(await gateway.generate(request()), { ok: true });
  assert.equal(calls, 1);
});

test("fast conversational phases learn provider latency and prefer the faster eligible route", async () => {
  const budget = makeBudget();
  const calls: string[] = [];
  const slow = {
    ...route(async () => ({ value: { route: "slow" }, usage: { inputTokens: 4, outputTokens: 2 }, finishReason: "complete" as const })),
    id: "slow",
    prepare() {
      return {
        inputTokensUpperBound: 13,
        invoke: async () => {
          calls.push("slow");
          await new Promise((resolve) => setTimeout(resolve, 120));
          return { value: { route: "slow" }, usage: { inputTokens: 4, outputTokens: 2 }, finishReason: "complete" as const };
        },
      };
    },
  };
  const fast = {
    ...route(async () => ({ value: { route: "fast" }, usage: { inputTokens: 4, outputTokens: 2 }, finishReason: "complete" as const })),
    id: "fast",
    prepare() {
      return {
        inputTokensUpperBound: 13,
        invoke: async () => {
          calls.push("fast");
          return { value: { route: "fast" }, usage: { inputTokens: 4, outputTokens: 2 }, finishReason: "complete" as const };
        },
      };
    },
  };
  const gateway = new TokenAwareGateway(budget, [slow, fast]);
  const conversationalRequest = { ...request(), phase: "understand" as const };

  assert.deepEqual(await gateway.generate(conversationalRequest), { route: "slow" });
  assert.deepEqual(await gateway.generate(conversationalRequest), { route: "fast" });
  assert.deepEqual(await gateway.generate(conversationalRequest), { route: "fast" });
  assert.deepEqual(calls, ["slow", "fast", "fast"]);
});

test("non-conversational phases keep cost-first routing after latency has been learned", async () => {
  const budget = new TokenBudget(
    { maxTokens: 10_000, maxCostNanoUsd: 1_000_000n, maxCalls: 10, maxInFlight: 1 },
    ["cheap", "fast"].map((key) => ({
      key,
      limit: { maxTokens: 10_000, maxCostNanoUsd: 1_000_000n, maxCalls: 10, maxInFlight: 1 },
      price: {
        inputNanoUsdPerToken: key === "cheap" ? 1n : 2n,
        outputNanoUsdPerToken: key === "cheap" ? 1n : 2n,
      },
    })),
  );
  const calls: string[] = [];
  const makeRoute = (id: string, budgetKey: string): InternalRoute => ({
    ...route(async () => ({
      value: { route: id },
      usage: { inputTokens: 4, outputTokens: 2 },
      finishReason: "complete",
    })),
    id,
    budgetKey,
    prepare() {
      return {
        inputTokensUpperBound: 13,
        invoke: async () => {
          calls.push(id);
          return {
            value: { route: id },
            usage: { inputTokens: 4, outputTokens: 2 },
            finishReason: "complete" as const,
          };
        },
      };
    },
  });
  const fast = makeRoute("fast", "fast");
  const routes = [fast];
  const gateway = new TokenAwareGateway(budget, routes);

  await gateway.generate({ ...request(), phase: "understand" });
  routes.push(makeRoute("cheap", "cheap"));
  calls.length = 0;

  assert.deepEqual(await gateway.generate({ ...request(), phase: "plan" }), { route: "cheap" });
  assert.deepEqual(calls, ["cheap"]);
});

test("uncapped output does not fail when actual usage exceeds a reserved output of zero", async () => {
  const budget = makeBudget(10_000);
  const gateway = new TokenAwareGateway(budget, [{
    ...route(async () => ({
      value: { ok: true },
      usage: { inputTokens: 10, outputTokens: 400 },
      finishReason: "complete",
    })),
    maxOutputTokens: 0,
    contextWindow: 8_000,
  }]);
  assert.deepEqual(await gateway.generate(request()), { ok: true });
  assert.equal(budget.snapshot().stopped, false);
  assert.equal(budget.snapshot().chargedTokens, 410);
});

test("uncapped route succeeds when a reasoning model reports usage far above the reservation", async () => {
  const budget = makeBudget(50_000);
  const gateway = new TokenAwareGateway(budget, [{
    ...route(async () => ({
      value: { ok: true },
      usage: { inputTokens: 80, outputTokens: 12_000 },
      finishReason: "complete",
    })),
    maxOutputTokens: 0,
    contextWindow: 32_000,
  }]);
  assert.deepEqual(await gateway.generate({ ...request(), phase: "subagent" }), { ok: true });
  assert.equal(budget.snapshot().stopped, false);
  assert.equal(budget.snapshot().chargedTokens, 12_080);
});

test("gateway does not fail over on provider authentication or billing errors", async () => {
  const budget = new TokenBudget(
    { maxTokens: 10_000, maxCostNanoUsd: 1_000_000n, maxCalls: 10, maxInFlight: 1 },
    ["primary", "fallback"].map((key) => ({
      key,
      limit: { maxTokens: 10_000, maxCostNanoUsd: 1_000_000n, maxCalls: 10, maxInFlight: 1 },
      price: { inputNanoUsdPerToken: 1n, outputNanoUsdPerToken: 1n },
    })),
  );
  let fallbackCalls = 0;
  const primary: InternalRoute = {
    ...route(async () => { throw new Error("Model gateway request failed (401): secret"); }),
    id: "primary",
    budgetKey: "primary",
  };
  const fallback: InternalRoute = {
    ...route(async () => {
      fallbackCalls += 1;
      return { value: { ok: true }, usage: { inputTokens: 1, outputTokens: 1 }, finishReason: "complete" };
    }),
    id: "fallback",
    budgetKey: "fallback",
  };
  const gateway = new TokenAwareGateway(budget, [primary, fallback]);

  await assert.rejects(gateway.generate(request()), (error: unknown) =>
    error instanceof GatewayError && error.message === "model_call_failed: provider_http_401_authentication_failed");
  assert.equal(fallbackCalls, 0);
  assert.equal(budget.snapshot().calls, 1);
});
