import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EncryptedFileSecurityAuditSink } from "./encrypted-audit.js";
import type { SecurityAuditEvent } from "./audit.js";

const event: SecurityAuditEvent = {
  id: "123e4567-e89b-42d3-a456-426614174001",
  at: "2026-12-24T00:00:00.000Z",
  runId: "run-1",
  principalId: "owner-1",
  toolName: "terminal.run",
  actionHash: "a".repeat(64),
  risk: "high",
  decision: "approval_required",
  input: { command: "echo safe", api_key: "super-secret-value" },
};

test("encrypted audit sink persists redacted authenticated records and rotates keys", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sofia-audit-test-"));
  const oldKey = Buffer.alloc(32, 1);
  const newKey = Buffer.alloc(32, 2);
  try {
    const oldSink = new EncryptedFileSecurityAuditSink("tenant-1", { activeKeyId: "old", keys: { old: oldKey } }, root);
    await oldSink.record(event);
    const dir = path.join(root, (await import("node:crypto")).createHash("sha256").update("tenant-1").digest("hex"));
    const filename = (await readdir(dir))[0]!;
    const recordPath = path.join(dir, filename);
    const raw = await readFile(recordPath, "utf8");
    assert.equal(raw.includes("super-secret-value"), false);
    assert.equal(JSON.parse(raw).keyId, "old");
    assert.equal((await oldSink.list())[0]?.input && JSON.stringify((await oldSink.list())[0]?.input).includes("super-secret-value"), false);

    const rotated = new EncryptedFileSecurityAuditSink("tenant-1", { activeKeyId: "new", keys: { old: oldKey, new: newKey } }, root);
    const second = { ...event, id: "123e4567-e89b-42d3-a456-426614174002", decision: "completed" as const };
    await rotated.record(second);
    assert.deepEqual((await rotated.list()).map(item => item.id), [event.id, second.id]);
    assert.equal(JSON.parse(await readFile(path.join(dir, second.id + ".json"), "utf8")).keyId, "new");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("encrypted audit sink detects tampering and refuses duplicate IDs", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sofia-audit-tamper-"));
  try {
    const sink = new EncryptedFileSecurityAuditSink("tenant-2", { activeKeyId: "k1", keys: { k1: Buffer.alloc(32, 4) } }, root);
    await sink.record(event);
    await assert.rejects(() => sink.record(event));
    const dir = path.join(root, (await import("node:crypto")).createHash("sha256").update("tenant-2").digest("hex"));
    const recordPath = path.join(dir, event.id + ".json");
    const envelope = JSON.parse(await readFile(recordPath, "utf8"));
    envelope.tag = Buffer.alloc(16).toString("base64");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(recordPath, JSON.stringify(envelope));
    await assert.rejects(() => sink.list());
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
