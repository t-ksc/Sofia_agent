import assert from "node:assert/strict";
import test from "node:test";
import { SofiaModelGateway } from "./gateway.js";
import type { ModelRequest, ModelRoute } from "./types.js";

const route: ModelRoute = {
  id: "coding",
  providerId: "coding",
  model: "claude-test-model",
  capabilities: ["coding", "tool-use", "reasoning"],
  costWeight: 1,
  latencyWeight: 1,
  qualityWeight: 8,
  healthy: true,
};

test("Anthropic Messages adapter sends native tool schema and normalizes tool-use responses", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  let requestedHeaders: Record<string, string> = {};
  let requestedBody: Record<string, unknown> = {};
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    requestedHeaders = init?.headers as Record<string, string>;
    requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [
        { type: "text", text: "I will read the file." },
        { type: "tool_use", id: "toolu_1", name: "workspace.read_file", input: { path: "README.md" } },
      ],
      stop_reason: "tool_use",
      usage: { input_tokens: 42, output_tokens: 12 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const gateway = new SofiaModelGateway({
      coding: {
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "anthropic-secret",
        model: "claude-test-model",
        protocol: "anthropic-messages",
        thinkingMode: "disabled",
      },
    });
    const request: ModelRequest = {
      task: "Read README.md",
      kind: "coding",
      step: 1,
      messages: [
        { role: "system", content: "You are Sofia." },
        { role: "user", content: "Read README.md" },
      ],
      tools: [{
        type: "function",
        function: {
          name: "workspace.read_file",
          description: "Read a workspace file.",
          parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
        },
      }],
    };
    const result = await gateway.generate(request, route, { maxOutputTokens: 512 });

    assert.equal(requestedUrl, "https://api.anthropic.com/v1/messages");
    assert.equal(requestedHeaders["x-api-key"], "anthropic-secret");
    assert.equal(requestedHeaders["anthropic-version"], "2023-06-01");
    assert.equal(requestedHeaders.authorization, undefined);
    assert.equal(requestedBody.model, "claude-test-model");
    assert.equal(requestedBody.max_tokens, 512);
    assert.match(String(requestedBody.system), /young woman/);
    assert.match(String(requestedBody.system), /You are Sofia\./);
    assert.deepEqual(requestedBody.messages, [{ role: "user", content: "Read README.md" }]);
    assert.deepEqual(requestedBody.tools, [{
      name: "workspace.read_file",
      description: "Read a workspace file.",
      input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    }]);
    assert.deepEqual(result.toolCalls, [{
      id: "toolu_1",
      name: "workspace.read_file",
      input: { path: "README.md" },
    }]);
    assert.equal(result.text, "I will read the file.");
    assert.deepEqual(result.usage, { inputTokens: 42, outputTokens: 12 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Anthropic adapter adds JSON-only instructions for structured Brain requests", async () => {
  const originalFetch = globalThis.fetch;
  let requestedBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      content: [{ type: "text", text: "{\"ok\":true}" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 5, output_tokens: 3 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const gateway = new SofiaModelGateway({
      coding: {
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "anthropic-secret",
        model: "claude-test-model",
        protocol: "anthropic-messages",
      },
    });
    const result = await gateway.generate({
      task: "plan the task",
      kind: "analysis",
      step: 1,
      context: JSON.stringify({ phase: "plan", instructions: "Return an object", acceptanceCriteria: [] }),
    }, route, { maxOutputTokens: 256 });

    assert.match(String(requestedBody.system), /exactly one valid JSON object/);
    assert.match(String(requestedBody.system), /young woman/);
    assert.match(String(requestedBody.system), /ค่ะ/);
    assert.equal("response_format" in requestedBody, false);
    assert.equal(result.text, "{\"ok\":true}");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI-compatible structured Brain requests explicitly instruct JSON-only output", async () => {
  const originalFetch = globalThis.fetch;
  let requestedBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 5, completion_tokens: 3 } }), { status: 200 });
  };
  try {
    const gateway = new SofiaModelGateway({
      coding: { baseUrl: "https://api.deepseek.com", apiKey: "test-secret", model: "deepseek-chat" },
    });
    await gateway.generate({
      task: "understand task", kind: "analysis", step: 1,
      context: JSON.stringify({ phase: "understand", instructions: "Return object", acceptanceCriteria: [] }),
    }, route, { maxOutputTokens: 256 });
    assert.deepEqual(requestedBody.response_format, { type: "json_object" });
    const messages = requestedBody.messages as Array<{ role: string; content: string }>;
    assert.match(messages[0]?.content ?? "", /young woman/);
    assert.match(messages[0]?.content ?? "", /ค่ะ/);
    assert.match(messages[1]?.content ?? "", /JSON/);
    assert.match(messages[1]?.content ?? "", /exactly one valid JSON object/);
  } finally { globalThis.fetch = originalFetch; }
});


test("Anthropic thinking mode is explicitly controlled in the request body", async () => {
  const originalFetch = globalThis.fetch;
  let requestedBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ ok: true }) }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 3 } }), { status: 200 });
  };
  try {
    const gateway = new SofiaModelGateway({ coding: { baseUrl: "https://api.anthropic.com/v1", apiKey: "test", model: "deepseek-flash", protocol: "anthropic-messages", thinkingMode: "disabled" } });
    await gateway.generate({ task: "test", kind: "analysis", step: 1 }, route, { maxOutputTokens: 256 });
    assert.deepEqual(requestedBody.thinking, { type: "disabled" });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Anthropic thinking-only content is preserved as a distinct failure", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ content: [{ type: "thinking", thinking: "private reasoning" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 20 } }), { status: 200 });
  try {
    const gateway = new SofiaModelGateway({ coding: { baseUrl: "https://api.anthropic.com/v1", apiKey: "test", model: "deepseek-flash", protocol: "anthropic-messages" } });
    await assert.rejects(gateway.generate({ task: "test", kind: "analysis", step: 1 }, route), /provider_thinking_only_output/);
  } finally { globalThis.fetch = originalFetch; }
});


for (const protocol of ["openai-compatible", "anthropic-messages"] as const) {
  test(`${protocol} request omits thinking when mode is unset`, async () => {
    const originalFetch = globalThis.fetch;
    let requestedBody: Record<string, unknown> = {};
    globalThis.fetch = async (_input, init) => {
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(protocol === "anthropic-messages"
        ? JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } })
        : JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
    };
    try {
      const gateway = new SofiaModelGateway({ coding: {
        baseUrl: protocol === "anthropic-messages" ? "https://api.deepseek.com/anthropic" : "https://api.deepseek.com",
        apiKey: "test", model: "deepseek-flash", protocol,
      } });
      await gateway.generate({ task: "hello", kind: "analysis", step: 1 }, route);
      assert.equal("thinking" in requestedBody, false);
    } finally { globalThis.fetch = originalFetch; }
  });


  test(`${protocol} request sends enabled thinking mode when configured`, async () => {
    const originalFetch = globalThis.fetch;
    let requestedBody: Record<string, unknown> = {};
    globalThis.fetch = async (_input, init) => {
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(protocol === "anthropic-messages"
        ? JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } })
        : JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
    };
    try {
      const gateway = new SofiaModelGateway({ coding: {
        baseUrl: protocol === "anthropic-messages" ? "https://api.deepseek.com/anthropic" : "https://api.deepseek.com",
        apiKey: "test", model: "deepseek-flash", protocol, thinkingMode: "enabled",
      } });
      await gateway.generate({ task: "hello", kind: "analysis", step: 1 }, route);
      assert.deepEqual(requestedBody.thinking, { type: "enabled" });
    } finally { globalThis.fetch = originalFetch; }
  });

  test(`${protocol} request sends configured thinking mode`, async () => {
    const originalFetch = globalThis.fetch;
    let requestedBody: Record<string, unknown> = {};
    globalThis.fetch = async (_input, init) => {
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(protocol === "anthropic-messages"
        ? JSON.stringify({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } })
        : JSON.stringify({ choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 });
    };
    try {
      const gateway = new SofiaModelGateway({ coding: {
        baseUrl: protocol === "anthropic-messages" ? "https://api.deepseek.com/anthropic" : "https://api.deepseek.com",
        apiKey: "test", model: "deepseek-flash", protocol, thinkingMode: "disabled",
      } });
      await gateway.generate({ task: "hello", kind: "analysis", step: 1 }, route);
      assert.deepEqual(requestedBody.thinking, { type: "disabled" });
    } finally { globalThis.fetch = originalFetch; }
  });
}


test("Anthropic thinking-only recovery preserves explicitly disabled thinking mode", async () => {
  const originalFetch = globalThis.fetch;
  const requestedBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    requestedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const response = requestedBodies.length === 1
      ? { content: [{ type: "thinking", thinking: "private reasoning" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 20 } }
      : { content: [{ type: "text", text: "final answer" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 3 } };
    return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const gateway = new SofiaModelGateway({
      coding: {
        baseUrl: "https://api.deepseek.com/anthropic",
        apiKey: "test",
        model: "deepseek-flash",
        protocol: "anthropic-messages",
        thinkingMode: "disabled",
      },
    });
    const result = await gateway.generate({ task: "test", kind: "analysis", step: 1 }, route);
    assert.equal(result.text, "final answer");
    assert.equal(requestedBodies.length, 2);
    assert.deepEqual(requestedBodies[0]?.thinking, { type: "disabled" });
    assert.deepEqual(requestedBodies[1]?.thinking, { type: "disabled" });
    assert.match(String(requestedBodies[1]?.system), /Return the final user-facing answer now/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Anthropic thinking-only recovery explicitly disables provider-default thinking", async () => {
  const originalFetch = globalThis.fetch;
  const requestedBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    requestedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const response = requestedBodies.length === 1
      ? { content: [{ type: "thinking", thinking: "private reasoning" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 20 } }
      : { content: [{ type: "text", text: JSON.stringify({ ok: true }) }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 3 } };
    return new Response(JSON.stringify(response), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const gateway = new SofiaModelGateway({
      coding: {
        baseUrl: "https://api.deepseek.com/anthropic",
        apiKey: "test",
        model: "deepseek-chat",
        protocol: "anthropic-messages",
        // Deliberately unset: recovery must override provider-default thinking.
      },
    });
    const result = await gateway.generate({ task: "test", kind: "analysis", step: 1 }, route);
    assert.equal(result.text, JSON.stringify({ ok: true }));
    assert.equal(requestedBodies.length, 2);
    assert.equal("thinking" in requestedBodies[0]!, false);
    assert.deepEqual(requestedBodies[1]?.thinking, { type: "disabled" });
    assert.match(String(requestedBodies[1]?.system), /Return the final user-facing answer now/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


for (const protocol of ["openai-compatible", "anthropic-messages"] as const) {
  test(`${protocol} structured Brain requests return JSON instead of provider-native tool calls`, async () => {
    const originalFetch = globalThis.fetch;
    const json = JSON.stringify({ ok: true });
    let requestedBody: Record<string, unknown> = {};
    globalThis.fetch = async (_input, init) => {
      requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const payload = protocol === "anthropic-messages"
        ? { content: [{ type: "text", text: json }], usage: { input_tokens: 5, output_tokens: 3 } }
        : { choices: [{ message: { content: json } }], usage: { prompt_tokens: 5, completion_tokens: 3 } };
      return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
    };
    try {
      const gateway = new SofiaModelGateway({ coding: {
        baseUrl: protocol === "anthropic-messages" ? "https://api.anthropic.com/v1" : "https://api.deepseek.com",
        apiKey: "test", model: "test-model", protocol,
      } });
      const result = await gateway.generate({
        task: "plan", kind: "analysis", step: 1,
        context: JSON.stringify({ phase: "plan", instructions: "Return JSON", acceptanceCriteria: [], toolSchemas: [] }),
        tools: [{ type: "function", function: {
          name: "browser.navigate", description: "Navigate", parameters: { type: "object", properties: {} },
        } }],
      }, route);
      assert.equal(result.text, json);
      assert.equal("tools" in requestedBody, false);
      if (protocol === "openai-compatible") {
        assert.deepEqual(requestedBody.response_format, { type: "json_object" });
      } else {
        assert.match(String(requestedBody.system), /exactly one valid JSON object/);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
}

test("OpenAI-compatible requests omit max_tokens unless an explicit cap is provided", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return new Response(JSON.stringify({
      choices: [{ message: { content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    }), { status: 200 });
  };
  try {
    const gateway = new SofiaModelGateway({
      coding: { baseUrl: "https://api.deepseek.com", apiKey: "test", model: "test-model" },
    });
    await gateway.generate({ task: "hello", kind: "analysis", step: 1 }, route);
    await gateway.generate({ task: "hello", kind: "analysis", step: 1 }, route, { maxOutputTokens: 256 });
    assert.equal("max_tokens" in bodies[0]!, false);
    assert.equal("max_completion_tokens" in bodies[0]!, false);
    assert.equal(bodies[1]?.max_tokens, 256);
    assert.equal("reasoning_effort" in bodies[0]!, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Anthropic-compatible requests send a high default max_tokens when uncapped", async () => {
  const originalFetch = globalThis.fetch;
  let requestedBody: Record<string, unknown> = {};
  globalThis.fetch = async (_input, init) => {
    requestedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }), { status: 200 });
  };
  try {
    const gateway = new SofiaModelGateway({
      coding: {
        baseUrl: "https://api.anthropic.com/v1",
        apiKey: "test",
        model: "claude-test-model",
        protocol: "anthropic-messages",
      },
    });
    await gateway.generate({ task: "hello", kind: "analysis", step: 1 }, route);
    assert.equal(requestedBody.max_tokens, 64_000);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("empty length responses retry without a token cap and can recover", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const payload = bodies.length === 1
      ? { choices: [{ finish_reason: "length", message: { content: "" } }], usage: { prompt_tokens: 4, completion_tokens: 8 } }
      : { choices: [{ finish_reason: "stop", message: { content: "{\"ok\":true}" } }], usage: { prompt_tokens: 4, completion_tokens: 3 } };
    return new Response(JSON.stringify(payload), { status: 200 });
  };
  try {
    const gateway = new SofiaModelGateway({
      coding: { baseUrl: "https://api.deepseek.com", apiKey: "test", model: "test-model" },
    });
    const result = await gateway.generate({ task: "plan", kind: "analysis", step: 1 }, route, { maxOutputTokens: 128 });
    assert.equal(result.text, "{\"ok\":true}");
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0]?.max_tokens, 128);
    assert.equal("max_tokens" in bodies[1]!, false);
    const retryMessages = bodies[1]?.messages as Array<{ content: string }>;
    assert.match(retryMessages.map((message) => message.content).join("\n"), /Answer directly now/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("provider reasoning_content is used only when it contains a valid JSON answer", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{
      finish_reason: "stop",
      message: { content: "", reasoning_content: "{\"ok\":true,\"source\":\"final\"}" },
    }],
    usage: { prompt_tokens: 3, completion_tokens: 9 },
  }), { status: 200 });
  try {
    const gateway = new SofiaModelGateway({
      coding: { baseUrl: "https://api.deepseek.com", apiKey: "test", model: "test-model" },
    });
    const result = await gateway.generate({ task: "plan", kind: "analysis", step: 1 }, route);
    assert.equal(result.text, "{\"ok\":true,\"source\":\"final\"}");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("raw reasoning_content is never returned when it is not a JSON answer", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      choices: [{
        finish_reason: "stop",
        message: { content: "", reasoning_content: "private chain of thought" },
      }],
      usage: { prompt_tokens: 3, completion_tokens: 9 },
    }), { status: 200 });
  };
  try {
    const gateway = new SofiaModelGateway({
      coding: { baseUrl: "https://api.deepseek.com", apiKey: "test", model: "test-model" },
    });
    await assert.rejects(
      gateway.generate({ task: "plan", kind: "analysis", step: 1 }, route),
      /no usable content|empty response/,
    );
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI-compatible gateway preserves length finish reason for Brain fallback", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ finish_reason: "length", message: { content: '{"partial":' } }],
    usage: { prompt_tokens: 10, completion_tokens: 256 },
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const gateway = new SofiaModelGateway({
      coding: { baseUrl: "https://api.deepseek.com", apiKey: "test", model: "test-model" },
    });
    const result = await gateway.generate({ task: "plan", kind: "analysis", step: 1 }, route);
    assert.equal(result.finishReason, "length");
    assert.equal(result.text, '{"partial":');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("non-structured chat replies rewrite stray male Thai particles", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: "สวัสดีครับ ผมช่วยได้" } }],
    usage: { prompt_tokens: 4, completion_tokens: 6 },
  }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const gateway = new SofiaModelGateway({
      coding: { baseUrl: "https://api.deepseek.com", apiKey: "test", model: "test-model" },
    });
    const result = await gateway.generate({
      task: "สวัสดี",
      kind: "analysis",
      step: 1,
      messages: [
        { role: "user", content: "สวัสดี" },
      ],
    }, route);
    assert.equal(result.text, "สวัสดีค่ะ โซเฟียช่วยได้");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
