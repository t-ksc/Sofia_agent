import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createSofiaApi } from "./server.js";
import { MemorySessionStore } from "../session/store.js";
import { ModelRouter } from "../models/router.js";
import type { ModelRoute } from "../models/types.js";

const route: ModelRoute = {
  id: "api-session-test",
  capabilities: ["fast"],
  costWeight: 1,
  latencyWeight: 1,
  qualityWeight: 1,
  healthy: true,
};

test("API sessions are persisted and scoped to the authenticated API key", async () => {
  const sessions = new MemorySessionStore();
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "Task completed." }) },
    router: { select: () => route, markUnhealthy: () => undefined },
    reviewer: { review: async () => ({ approved: true, reason: "Output verified." }) },
    sessionStore: sessions,
  }, {
    apiKeys: {
      "key-one": ["agent:run", "agent:read"],
      "key-two": ["agent:run", "agent:read"],
    },
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const startAndWait = async (apiKey: string, task: string) => {
    const started = await fetch(`${baseUrl}/v1/agent/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ task, sessionId: "shared-client-session", async: true }),
    });
    assert.equal(started.status, 202);
    const initial = await started.json() as { id: string };
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${baseUrl}/v1/agent/runs/${initial.id}`, {
        headers: { authorization: `Bearer ${apiKey}` },
      });
      assert.equal(response.status, 200);
      const run = await response.json() as { status: string };
      if (run.status === "completed") return;
      if (run.status === "failed" || run.status === "cancelled") {
        throw new Error(`API run ended with status ${run.status}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("API run did not finish within the test deadline");
  };

  try {
    await startAndWait("key-one", "first user's task");
    await startAndWait("key-two", "second user's task");

    const idFor = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 32);
    assert.deepEqual(sessions.get(`${idFor("key-one")}:shared-client-session`)?.messages, [
      "user: first user's task",
      "assistant: Task completed.",
    ]);
    assert.deepEqual(sessions.get(`${idFor("key-two")}:shared-client-session`)?.messages, [
      "user: second user's task",
      "assistant: Task completed.",
    ]);
    assert.equal(sessions.get("shared-client-session"), undefined);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});


test("API lists configured models and honors an explicit model route", async () => {
  const routes: ModelRoute[] = [
    { id: "fast", model: "vendor/fast-model", capabilities: ["fast"], costWeight: 1, latencyWeight: 1, qualityWeight: 5, healthy: true },
    { id: "coding", model: "vendor/coding-model", capabilities: ["coding", "tool-use", "reasoning"], costWeight: 2, latencyWeight: 2, qualityWeight: 8, healthy: true },
  ];
  const router = new ModelRouter(routes);
  const selected: string[] = [];
  const server = createSofiaApi({
    provider: {
      generate: async (_request, route) => {
        selected.push(route.id);
        return { text: "Task completed." };
      },
    },
    router,
    reviewer: { review: async () => ({ approved: true, reason: "Output verified." }) },
  }, {
    apiKeys: { "model-key": ["agent:run", "agent:read"] },
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const baseUrl = "http://127.0.0.1:" + address.port;
  try {
    const listed = await fetch(baseUrl + "/v1/models", {
      headers: { authorization: "Bearer model-key" },
    });
    assert.equal(listed.status, 200);
    const payload = await listed.json() as { automaticSelection: boolean; models: Array<{ id: string; model: string }> };
    assert.equal(payload.automaticSelection, true);
    assert.deepEqual(payload.models.map((model) => ({ id: model.id, model: model.model })), [
      { id: "fast", model: "vendor/fast-model" },
      { id: "coding", model: "vendor/coding-model" },
    ]);

    const response = await fetch(baseUrl + "/v1/agent/runs", {
      method: "POST",
      headers: { authorization: "Bearer model-key", "content-type": "application/json" },
      body: JSON.stringify({ task: "do a general task", modelRouteId: "coding" }),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(selected, ["coding"]);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("API rejects unknown model routes before starting a run", async () => {
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "Should not run." }) },
    router: new ModelRouter([route]),
    reviewer: { review: async () => ({ approved: true, reason: "unused" }) },
  }, { apiKeys: { "model-key": ["agent:run"] } });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const response = await fetch("http://127.0.0.1:" + address.port + "/v1/agent/runs", {
      method: "POST",
      headers: { authorization: "Bearer model-key", "content-type": "application/json" },
      body: JSON.stringify({ task: "do a task", modelRouteId: "not-configured" }),
    });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "invalid_model_route" });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});


test("platform self-development endpoint is restricted to the configured owner key", async () => {
  const ownerToken = "owner-secret";
  const ownerKeyId = createHash("sha256").update(ownerToken).digest("hex").slice(0, 32);
  let runtimeCalls = 0;
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "unused" }) },
    router: new ModelRouter([route]),
    reviewer: { review: async () => ({ approved: true, reason: "unused" }) },
  }, {
    apiKeys: {
      [ownerToken]: ["agent:run", "platform:self-develop"],
      "ordinary-user-token": ["agent:run", "platform:self-develop"],
    },
    selfDevelopment: {
      ownerKeyId,
      runtime: {
        run: async ({ issueId }) => {
          runtimeCalls += 1;
          return { stage: "rejected", issueId, evidence: [], detail: "test result" };
        },
      },
    },
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const endpoint = "http://127.0.0.1:" + address.port + "/v1/platform/self-development";
  const headers = { "content-type": "application/json" };
  try {
    const denied = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, authorization: "Bearer ordinary-user-token" },
      body: JSON.stringify({ issueId: "42" }),
    });
    assert.equal(denied.status, 403);
    assert.equal(runtimeCalls, 0);

    const allowed = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, authorization: "Bearer " + ownerToken },
      body: JSON.stringify({ issueId: "42" }),
    });
    assert.equal(allowed.status, 200);
    assert.equal(runtimeCalls, 1);

    const malformed = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, authorization: "Bearer " + ownerToken },
      body: JSON.stringify({ issueId: "../main" }),
    });
    assert.equal(malformed.status, 400);
    assert.equal(runtimeCalls, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});


test("platform self-development endpoint stays disabled when no owner runtime is configured", async () => {
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "unused" }) },
    router: new ModelRouter([route]),
    reviewer: { review: async () => ({ approved: true, reason: "unused" }) },
  }, { apiKeys: { "owner-token": ["agent:run", "platform:self-develop"] } });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const response = await fetch("http://127.0.0.1:" + address.port + "/v1/platform/self-development", {
      method: "POST",
      headers: { authorization: "Bearer owner-token", "content-type": "application/json" },
      body: JSON.stringify({ issueId: "42" }),
    });
    assert.equal(response.status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("platform self-development endpoint requires its dedicated scope for the owner", async () => {
  const ownerToken = "owner-without-scope";
  const ownerKeyId = createHash("sha256").update(ownerToken).digest("hex").slice(0, 32);
  let runtimeCalls = 0;
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "unused" }) },
    router: new ModelRouter([route]),
    reviewer: { review: async () => ({ approved: true, reason: "unused" }) },
  }, {
    apiKeys: { [ownerToken]: ["agent:run"] },
    selfDevelopment: {
      ownerKeyId,
      runtime: {
        run: async ({ issueId }) => {
          runtimeCalls += 1;
          return { stage: "rejected", issueId, evidence: [], detail: "test result" };
        },
      },
    },
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    const response = await fetch("http://127.0.0.1:" + address.port + "/v1/platform/self-development", {
      method: "POST",
      headers: { authorization: "Bearer " + ownerToken, "content-type": "application/json" },
      body: JSON.stringify({ issueId: "42" }),
    });
    assert.equal(response.status, 403);
    assert.equal(runtimeCalls, 0);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("platform self-development aborts its runtime when the client disconnects", async () => {
  const ownerToken = "disconnect-owner-token";
  const ownerKeyId = createHash("sha256").update(ownerToken).digest("hex").slice(0, 32);
  let runtimeStarted!: () => void;
  const started = new Promise<void>((resolve) => { runtimeStarted = resolve; });
  let runtimeSignal: AbortSignal | undefined;
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "unused" }) },
    router: new ModelRouter([route]),
    reviewer: { review: async () => ({ approved: true, reason: "unused" }) },
  }, {
    apiKeys: { [ownerToken]: ["platform:self-develop"] },
    selfDevelopment: {
      ownerKeyId,
      runtime: {
        run: async ({ issueId }, signal) => {
          runtimeSignal = signal;
          runtimeStarted();
          return await new Promise((resolve) => {
            if (signal.aborted) {
              resolve({ stage: "failed", issueId, evidence: [], detail: "aborted" });
              return;
            }
            signal.addEventListener("abort", () => {
              resolve({ stage: "failed", issueId, evidence: [], detail: "aborted" });
            }, { once: true });
          });
        },
      },
    },
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const requestController = new AbortController();
  try {
    const request = fetch("http://127.0.0.1:" + address.port + "/v1/platform/self-development", {
      method: "POST",
      signal: requestController.signal,
      headers: { authorization: "Bearer " + ownerToken, "content-type": "application/json" },
      body: JSON.stringify({ issueId: "42" }),
    }).catch(() => undefined);
    await started;
    requestController.abort();
    await request;
    assert.equal(runtimeSignal?.aborted, true);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
