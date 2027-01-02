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

test("API exposes a pinned-key-verifiable Sofia identity and signs verifier challenges", async () => {
  const { generateAgentIdentityKeyPair, verifyAgentIdentity, verifyAgentIdentityProof, AgentIdentityChallengeStore } = await import("../security/agent-identity.js");
  const keys = generateAgentIdentityKeyPair();
  const previous = {
    id: process.env.SOFIA_AGENT_ID,
    privateKey: process.env.SOFIA_AGENT_IDENTITY_PRIVATE_KEY,
    publicKey: process.env.SOFIA_AGENT_IDENTITY_PUBLIC_KEY,
    audience: process.env.SOFIA_AGENT_IDENTITY_AUDIENCE,
  };
  process.env.SOFIA_AGENT_ID = "sofia:test";
  process.env.SOFIA_AGENT_IDENTITY_PRIVATE_KEY = keys.privateKey;
  process.env.SOFIA_AGENT_IDENTITY_PUBLIC_KEY = keys.publicKey;
  process.env.SOFIA_AGENT_IDENTITY_AUDIENCE = "test-verifier";
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "unused" }) },
    router: { select: () => route, markUnhealthy: () => undefined },
    reviewer: { review: async () => ({ approved: true, reason: "unused" }) },
  }, { apiKeys: { "identity-key": ["agent:read", "agent:run"] } });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const headers = { authorization: "Bearer identity-key", "content-type": "application/json" };
  try {
    const identityResponse = await fetch(base + "/v1/identity", { headers });
    assert.equal(identityResponse.status, 200);
    const identityPayload = await identityResponse.json() as { identity: import("../security/agent-identity.js").AgentIdentity };
    assert.equal(verifyAgentIdentity(identityPayload.identity, keys.publicKey, "sofia:test"), true);

    const verifierChallenges = new AgentIdentityChallengeStore();
    const challenge = verifierChallenges.issue();
    const proofResponse = await fetch(base + "/v1/identity/proof", {
      method: "POST", headers, body: JSON.stringify({ audience: "verifier:customer-42", challenge }),
    });
    assert.equal(proofResponse.status, 200);
    const proofPayload = await proofResponse.json() as { proof: import("../security/agent-identity.js").AgentIdentityProof };
    assert.equal(proofPayload.proof.audience, "verifier:customer-42");
    assert.equal(proofPayload.proof.challenge, challenge);
    assert.equal(proofPayload.proof.agentId, "sofia:test");

    assert.equal(verifyAgentIdentityProof({
      proof: proofPayload.proof,
      identity: identityPayload.identity,
      audience: "verifier:customer-42",
      challengeStore: verifierChallenges,
    }), true);

    const challengeResponse = await fetch(base + "/v1/identity/challenge", { headers });
    assert.equal(challengeResponse.status, 200);
    const challengePayload = await challengeResponse.json() as { audience: string; challenge: string };
    const { proveAgentIdentity } = await import("../security/agent-identity.js");
    const apiProof = proveAgentIdentity({
      identity: identityPayload.identity,
      privateKey: keys.privateKey,
      audience: challengePayload.audience,
      challenge: challengePayload.challenge,
    });
    const verifiedResponse = await fetch(base + "/v1/identity/verify", {
      method: "POST", headers, body: JSON.stringify({ proof: apiProof }),
    });
    assert.equal(verifiedResponse.status, 200);
    assert.deepEqual(await verifiedResponse.json(), { verified: true });
    const replayResponse = await fetch(base + "/v1/identity/verify", {
      method: "POST", headers, body: JSON.stringify({ proof: apiProof }),
    });
    assert.equal(replayResponse.status, 401);
    assert.deepEqual(await replayResponse.json(), { verified: false });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    if (previous.id === undefined) delete process.env.SOFIA_AGENT_ID; else process.env.SOFIA_AGENT_ID = previous.id;
    if (previous.privateKey === undefined) delete process.env.SOFIA_AGENT_IDENTITY_PRIVATE_KEY; else process.env.SOFIA_AGENT_IDENTITY_PRIVATE_KEY = previous.privateKey;
    if (previous.publicKey === undefined) delete process.env.SOFIA_AGENT_IDENTITY_PUBLIC_KEY; else process.env.SOFIA_AGENT_IDENTITY_PUBLIC_KEY = previous.publicKey;
    if (previous.audience === undefined) delete process.env.SOFIA_AGENT_IDENTITY_AUDIENCE; else process.env.SOFIA_AGENT_IDENTITY_AUDIENCE = previous.audience;
  }
});
