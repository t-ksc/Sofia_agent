import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { loadComputerUseConfig } from "../computer/config.js";
import { MemoryComputerSurface } from "../computer/memory-surface.js";
import { ComputerOwnerGate } from "../computer/owner.js";
import { ScriptedComputerPlanner } from "../computer/planner.js";
import { LiveComputerRuntime } from "../computer/runtime.js";
import { LiveViewTokenStore } from "./tokens.js";

test("live-view tokens authenticate and expire", () => {
  let now = 1_000;
  const store = new LiveViewTokenStore(5_000, () => now);
  const grant = store.issue({ sessionId: "sess", principalId: "discord:owner", takeover: false });
  assert.equal(store.redeem(grant.token)?.sessionId, "sess");
  assert.equal(store.redeem("0".repeat(48)), undefined);
  assert.equal(store.redeem("not-a-token"), undefined);
  now = 6_001;
  assert.equal(store.redeem(grant.token), undefined);
});

test("live-view HTTP rejects missing tokens and blocks input until takeover", async () => {
  const runtime = new LiveComputerRuntime({
    config: { ...loadComputerUseConfig({ PORT: "0" }), publicBaseUrl: "http://127.0.0.1" },
    owners: new ComputerOwnerGate(["discord:owner"]),
    surfaceFactory: () => new MemoryComputerSurface(),
    planner: new ScriptedComputerPlanner(() => ({ actions: [{ type: "wait", ms: 50 }] })),
  });
  const session = await runtime.startSession({
    principalId: "discord:owner",
    channelKey: "discord:chan",
    task: "watch",
    mode: "act",
  });
  session.pause("paused");
  const watch = runtime.tokens.issue({ sessionId: session.id, principalId: "discord:owner", takeover: false });
  const server = createServer((req, res) => {
    void runtime.handleHttp(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  try {
    const missing = await fetch(base + "/live/" + "a".repeat(48));
    assert.equal(missing.status, 401);

    const page = await fetch(base + "/live/" + watch.token);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Watch only/);

    const denied = await fetch(base + "/live/" + watch.token + "/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "click", x: 1, y: 1 }),
    });
    assert.equal(denied.status, 403);

    session.pause("takeover");
    const takeover = runtime.tokens.issue({ sessionId: session.id, principalId: "discord:owner", takeover: true });
    const allowed = await fetch(base + "/live/" + takeover.token + "/input", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "click", x: 1, y: 1 }),
    });
    assert.equal(allowed.status, 200);
  } finally {
    session.stop();
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
