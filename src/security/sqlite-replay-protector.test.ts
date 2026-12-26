import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SqliteReplayProtector } from "./sqlite-replay-protector.js";

test("SQLite replay protection persists nonce claims across instances", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sofia-replay-"));
  const filePath = path.join(directory, "security.sqlite");
  const first = await SqliteReplayProtector.open({ filePath, namespace: "tenant-a", ttlMs: 5_000 });
  try {
    assert.equal(first.accept("nonce-value-000001", 10_000), true);
    assert.equal(first.accept("nonce-value-000001", 10_001), false);
    const second = await SqliteReplayProtector.open({ filePath, namespace: "tenant-a", ttlMs: 5_000 });
    try {
      assert.equal(second.accept("nonce-value-000001", 10_002), false);
      assert.equal(second.accept("nonce-value-000002", 10_002), true);
      assert.equal(second.accept("nonce-value-000001", 15_000), true);
    } finally {
      second.close();
    }
  } finally {
    first.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite replay protection isolates namespaces and fails closed at capacity", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sofia-replay-capacity-"));
  const filePath = path.join(directory, "security.sqlite");
  const first = await SqliteReplayProtector.open({ filePath, namespace: "tenant-a", maxEntries: 1 });
  const second = await SqliteReplayProtector.open({ filePath, namespace: "tenant-b", maxEntries: 1 });
  try {
    assert.equal(first.accept("nonce-value-000001", 20_000), true);
    assert.throws(() => first.accept("nonce-value-000002", 20_001), /capacity reached/);
    assert.equal(second.accept("nonce-value-000001", 20_001), true);
  } finally {
    first.close();
    second.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("SQLite replay protection rejects malformed nonces and validates options", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sofia-replay-invalid-"));
  const filePath = path.join(directory, "security.sqlite");
  try {
    const store = await SqliteReplayProtector.open({ filePath });
    assert.equal(store.accept("short"), false);
    assert.throws(() => store.accept("nonce-value-000003", -1), /timestamp/);
    store.close();
    await assert.rejects(() => SqliteReplayProtector.open({ filePath, ttlMs: 10 }), /Replay TTL/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
