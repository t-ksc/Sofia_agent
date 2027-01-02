import assert from "node:assert/strict";
import test from "node:test";
import { BrowserScreenshotStore, redactScreenshotPayload } from "./screenshot-store.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24, 1),
]);

test("screenshot store never exposes a principal-scoped capture to another or anonymous principal", () => {
  const store = new BrowserScreenshotStore(64);
  store.captureFromToolResult("run-private", "telegram:owner", { imageBase64: PNG.toString("base64") });
  assert.equal(store.peek("run-private", "telegram:owner")?.principalId, "telegram:owner");
  assert.equal(store.peek("run-private", "telegram:other"), undefined);
  assert.equal(store.peek("run-private"), undefined);
});

test("screenshot store evicts oldest runs when its run bound is exceeded", () => {
  const store = new BrowserScreenshotStore(64, 60_000, 2);
  for (const runId of ["run-1", "run-2", "run-3"]) {
    store.captureFromToolResult(runId, undefined, { imageBase64: PNG.toString("base64") });
  }
  assert.equal(store.peek("run-1"), undefined);
  assert.ok(store.peek("run-2"));
  assert.ok(store.peek("run-3"));
});

test("screenshot store keeps concurrent runs isolated and rejects oversized or non-PNG payloads", () => {
  const store = new BrowserScreenshotStore(64);
  const first = store.captureFromToolResult("run-a", "discord:1", { imageBase64: PNG.toString("base64") });
  const second = store.captureFromToolResult("run-b", "discord:2", { imageBase64: PNG.toString("base64") });
  assert.equal(first?.byteLength, PNG.length);
  assert.equal(second?.byteLength, PNG.length);
  assert.equal(store.peek("run-a", "discord:2"), undefined);
  assert.equal(store.take("run-a", "discord:1")?.bytes.equals(PNG), true);
  assert.equal(store.peek("run-b", "discord:2")?.principalId, "discord:2");
  assert.equal(store.captureFromToolResult("run-c", "discord:3", { imageBase64: Buffer.alloc(80, 2).toString("base64") }), undefined);
  assert.deepEqual(redactScreenshotPayload({ imageBase64: "abc", ok: true }), { ok: true, screenshotCaptured: true, encodedLength: 3 });
});
