import assert from "node:assert/strict";
import test from "node:test";
import { verifyAction } from "./verify.js";
import { MemoryComputerSurface } from "./memory-surface.js";

test("verification waits for an asynchronous browser transition before failing a click", async () => {
  const surface = new MemoryComputerSurface();
  await surface.start();
  let reads = 0;
  surface.fingerprint = async () => {
    reads += 1;
    return reads === 1 ? "before" : "after";
  };

  const result = await verifyAction(
    surface,
    { type: "click", role: "button", name: "Continue" },
    "before",
    [0],
  );

  assert.equal(result.verified, true);
  assert.equal(result.unexpected, false);
  assert.equal(result.detail, "state changed after settling");
  assert.equal(reads, 2);
});

test("verification still reports an unchanged action after the settling window", async () => {
  const surface = new MemoryComputerSurface();
  await surface.start();
  surface.fingerprint = async () => "before";

  const result = await verifyAction(
    surface,
    { type: "click", x: 100, y: 100 },
    "before",
    [0, 0],
  );

  assert.equal(result.verified, false);
  assert.equal(result.unexpected, true);
  assert.match(result.detail, /after settling/);
});

test("wait actions do not require a page fingerprint change", async () => {
  const surface = new MemoryComputerSurface();
  await surface.start();
  surface.fingerprint = async () => {
    throw new Error("wait must not request a fingerprint");
  };

  const result = await verifyAction(surface, { type: "wait", ms: 100 }, "before");
  assert.equal(result.verified, true);
  assert.equal(result.unexpected, false);
});
