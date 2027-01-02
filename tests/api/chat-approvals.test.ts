import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { createSofiaApi } from "../../src/api/server.js";
import type { AgentDependencies } from "../../src/agent/types.js";
import type { ModelProvider, ModelRoute } from "../../src/models/types.js";
import { ChatApprovalBroker } from "../../src/integrations/messaging/chat-approval.js";
import { browserScreenshotStore } from "../../src/browser/screenshot-store.js";

const route: ModelRoute = {
  id: "test-route",
  capabilities: ["coding", "reasoning", "tool-use"],
  costWeight: 1,
  latencyWeight: 1,
  qualityWeight: 10,
  healthy: true,
};
const token = "approval-test-token";
const principalId = createHash("sha256").update(token).digest("hex").slice(0, 32);
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("api-shot"),
]);

function dependencies(): AgentDependencies {
  return {
    provider: { async generate() { return { text: "ok" }; } } as ModelProvider,
    router: { select: () => route, markUnhealthy() {} },
    reviewer: { async review() { return { approved: true, reason: "test" }; } },
  };
}

test("HTTP API lists and decides tool approvals and returns screenshot PNGs", async () => {
  const approvals = new ChatApprovalBroker({ timeoutMs: 2_000 });
  const server = createSofiaApi(dependencies(), {
    apiKeys: { [token]: ["agent:run", "agent:read"] },
    chatApprovals: approvals,
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const headers = { authorization: "Bearer " + token, "content-type": "application/json" };
  try {
    approvals.bindTarget({
      platform: "api",
      userId: principalId,
      channelId: "brain-run-api",
      principalId,
      brainRunId: "brain-run-api",
    });
    const pending = approvals.handler({
      runId: "brain-run-api",
      principalId,
      toolName: "browser.click",
      input: { selector: "button" },
      actionHash: "hash-api",
      risk: "high",
    });
    let approvalId = "";
    for (let i = 0; i < 30 && !approvalId; i += 1) {
      const listed = await fetch(base + "/v1/tool-approvals", { headers });
      assert.equal(listed.status, 200);
      const body = await listed.json() as { approvals: Array<{ id: string }> };
      approvalId = body.approvals[0]?.id ?? "";
      if (!approvalId) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(approvalId);
    const decided = await fetch(base + "/v1/tool-approvals/" + approvalId + "/decision", {
      method: "POST",
      headers,
      body: JSON.stringify({ approve: true }),
    });
    assert.equal(decided.status, 200);
    assert.equal(await pending, true);

    browserScreenshotStore.captureFromToolResult("brain-run-api", principalId, { imageBase64: PNG.toString("base64") });
    const missing = await fetch(base + "/v1/agent/runs/missing/screenshot", { headers });
    assert.equal(missing.status, 404);
  } finally {
    approvals.shutdown();
    browserScreenshotStore.clear("brain-run-api");
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
