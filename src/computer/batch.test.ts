import assert from "node:assert/strict";
import test from "node:test";
import { executeActionBatch } from "./batch.js";
import { MemoryComputerSurface } from "./memory-surface.js";

test("batch execution verifies each action and stops on an unexpected unchanged state", async () => {
  const surface = new MemoryComputerSurface();
  await surface.start();
  const ok = await executeActionBatch(surface, [
    { type: "goto", url: "https://example.test/start" },
    { type: "click", x: 10, y: 12 },
    { type: "type", text: "hello" },
  ], "fixture", { verifyEachAction: true });
  assert.equal(ok.unexpected, false);
  assert.equal(ok.results.length, 3);
  assert.equal(ok.results.every((item) => item.ok && item.verified), true);
  assert.equal(surface.state.url, "https://example.test/start");
  assert.deepEqual(surface.state.typed, ["hello"]);

  surface.failNextVerification = true;
  const unexpected = await executeActionBatch(surface, [
    { type: "click", x: 1, y: 1 },
    { type: "type", text: "should-not-run" },
  ], "fixture", { verifyEachAction: true });
  assert.equal(unexpected.unexpected, true);
  assert.equal(unexpected.results.length, 1);
  assert.equal(surface.state.typed.includes("should-not-run"), false);
});

test("fastest batches can skip intermediate verification and still check the last action", async () => {
  const surface = new MemoryComputerSurface();
  await surface.start();
  const result = await executeActionBatch(surface, [
    { type: "click", x: 2, y: 2 },
    { type: "scroll", dy: 200 },
    { type: "key", key: "Enter" },
  ], "fixture", { verifyEachAction: false });
  assert.equal(result.results.length, 3);
  assert.equal(result.results[0]?.verified, false);
  assert.equal(result.results[2]?.verified, true);
});

test("CAPTCHA pages are never acted on", async () => {
  const surface = new MemoryComputerSurface();
  await surface.start();
  const result = await executeActionBatch(surface, [
    { type: "click", x: 4, y: 4 },
  ], "Please complete the CAPTCHA to continue", { verifyEachAction: true });
  assert.equal(result.captchaBlocked, true);
  assert.equal(surface.state.clicks.length, 0);
});
