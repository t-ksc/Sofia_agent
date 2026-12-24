import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { EncryptedFileCheckpointStore, type CheckpointKeyRing } from "./durable-checkpoint.js";
import type { Checkpoint } from "./checkpoint.js";

const checkpoint: Checkpoint = {
  id: "123e4567-e89b-42d3-a456-426614174000",
  revision: "rev-1",
  files: { "private.txt": "sensitive checkpoint content" },
  trackedFiles: ["private.txt"],
  untrackedFiles: [],
  gitAvailable: true,
};

test("encrypted checkpoint store encrypts at rest and supports decrypt-old/write-new rotation", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sofia-checkpoint-test-"));
  const oldKey = Buffer.alloc(32, 7);
  const newKey = Buffer.alloc(32, 9);
  const oldRing: CheckpointKeyRing = { activeKeyId: "old", keys: { old: oldKey } };
  const rotatedRing: CheckpointKeyRing = { activeKeyId: "new", keys: { old: oldKey, new: newKey } };
  try {
    const oldStore = new EncryptedFileCheckpointStore("tenant-a", root, oldRing);
    await oldStore.save(checkpoint);
    const recordPath = path.join(root, (await import("node:crypto")).createHash("sha256").update("tenant-a").digest("hex"), checkpoint.id + ".json");
    const rawOld = await readFile(recordPath, "utf8");
    assert.equal(rawOld.includes("sensitive checkpoint content"), false);
    assert.equal(JSON.parse(rawOld).keyId, "old");

    const rotatedStore = new EncryptedFileCheckpointStore("tenant-a", root, rotatedRing);
    assert.deepEqual(await rotatedStore.load(checkpoint.id), checkpoint);
    await rotatedStore.save({ ...checkpoint, revision: "rev-2" });
    assert.equal(JSON.parse(await readFile(recordPath, "utf8")).keyId, "new");
    assert.deepEqual(await rotatedStore.load(checkpoint.id), { ...checkpoint, revision: "rev-2" });

    const tampered = JSON.parse(await readFile(recordPath, "utf8"));
    tampered.tag = Buffer.alloc(16, 0).toString("base64");
    await import("node:fs/promises").then(({ writeFile }) => writeFile(recordPath, JSON.stringify(tampered)));
    await assert.rejects(() => rotatedStore.load(checkpoint.id));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("encrypted checkpoint store refuses legacy plaintext records", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sofia-checkpoint-legacy-"));
  try {
    const legacy = new EncryptedFileCheckpointStore("tenant-b", root);
    await legacy.save(checkpoint);
    const encrypted = new EncryptedFileCheckpointStore("tenant-b", root, {
      activeKeyId: "active",
      keys: { active: Buffer.alloc(32, 3) },
    });
    await assert.rejects(() => encrypted.load(checkpoint.id), /Legacy plaintext checkpoint/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
