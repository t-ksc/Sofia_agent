import assert from "node:assert/strict";
import test from "node:test";
import { RustCoreBridge, RustCoreBridgeError } from "./bridge.js";

test("rejects invalid timeout configuration", () => {
  assert.throws(
    () => new RustCoreBridge({ timeoutMs: 0 }),
    (error: unknown) => error instanceof RustCoreBridgeError && error.code === "INVALID_OPTIONS",
  );
});

test("rejects invalid output limit configuration", () => {
  assert.throws(
    () => new RustCoreBridge({ maxOutputBytes: 0 }),
    (error: unknown) => error instanceof RustCoreBridgeError && error.code === "INVALID_OPTIONS",
  );
});

test("rejects an already-aborted request without spawning a process", async () => {
  const controller = new AbortController();
  controller.abort();
  const bridge = new RustCoreBridge({ binaryPath: "/does/not/need/to/exist" });
  await assert.rejects(
    bridge.validate({ task_id: "test" }, controller.signal),
    (error: unknown) => error instanceof RustCoreBridgeError && error.code === "ABORTED",
  );
});

test("rejects oversized JSON before starting Rust Core", async () => {
  const bridge = new RustCoreBridge({
    binaryPath: "/does/not/need/to/exist",
    maxOutputBytes: 16,
  });
  await assert.rejects(
    bridge.analyze("this source is larger than sixteen bytes"),
    (error: unknown) => error instanceof RustCoreBridgeError && error.code === "OUTPUT_LIMIT",
  );
});

test("rejects cyclic requests as non-JSON serializable", async () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const bridge = new RustCoreBridge({ binaryPath: "/does/not/need/to/exist" });
  await assert.rejects(
    bridge.validate(cyclic),
    (error: unknown) => error instanceof RustCoreBridgeError && error.code === "INVALID_OPTIONS",
  );
});
