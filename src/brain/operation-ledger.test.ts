import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FileOperationLedger, inspectOperationLedger } from "./operation-ledger.js";

test("operation ledger appends ordered hash-chained events without storing payloads", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sofia-operation-ledger-"));
  try {
    const ledger = new FileOperationLedger("test", root);
    const intent = await ledger.append({
      runId: "run-1", operationId: "op-1", stepId: "write-file",
      tool: "workspace.write_file", status: "intent", timestamp: "2026-01-01T00:00:00.000Z",
    });
    const started = await ledger.append({
      runId: "run-1", operationId: "op-1", stepId: "write-file",
      tool: "workspace.write_file", status: "started", timestamp: "2026-01-01T00:00:01.000Z",
    });
    const succeeded = await ledger.append({
      runId: "run-1", operationId: "op-1", stepId: "write-file",
      tool: "workspace.write_file", status: "succeeded", timestamp: "2026-01-01T00:00:02.000Z",
    });

    assert.equal(intent.sequence, 1);
    assert.equal(started.sequence, 2);
    assert.equal(started.previousHash, intent.hash);
    assert.equal(succeeded.previousHash, started.hash);
    assert.deepEqual((await ledger.read("run-1")).map((entry) => entry.status), [
      "intent", "started", "succeeded",
    ]);
    const file = path.join(root, createHash("sha256").update("test").digest("hex"),
      createHash("sha256").update("run-1").digest("hex") + ".jsonl");
    const source = await fs.readFile(file, "utf8");
    assert.equal(source.includes("hello-secret-payload"), false);
    const directory = await fs.stat(path.dirname(file));
    const fileStat = await fs.stat(file);
    assert.equal(directory.mode & 0o777, 0o700);
    assert.equal(fileStat.mode & 0o777, 0o600);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("operation ledger serializes concurrent appends across store instances", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sofia-operation-ledger-"));
  try {
    const first = new FileOperationLedger("concurrent", root);
    const second = new FileOperationLedger("concurrent", root);
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      (index % 2 ? first : second).append({
        runId: "run-concurrent", operationId: "op-" + index,
        stepId: "step-" + index, tool: "workspace.read_file", status: "intent",
      }),
    ));
    const records = await first.read("run-concurrent");
    assert.equal(records.length, 12);
    assert.deepEqual(records.map((record) => record.sequence),
      Array.from({ length: 12 }, (_, index) => index + 1));
    for (let index = 1; index < records.length; index += 1) {
      assert.equal(records[index]?.previousHash, records[index - 1]?.hash);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("operation ledger rejects tampered and incomplete records", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sofia-operation-ledger-"));
  try {
    const ledger = new FileOperationLedger("integrity", root);
    await ledger.append({
      runId: "run-integrity", operationId: "op-1", stepId: "step-1",
      tool: "workspace.read_file", status: "intent",
    });
    const file = path.join(root, createHash("sha256").update("integrity").digest("hex"),
      createHash("sha256").update("run-integrity").digest("hex") + ".jsonl");
    const original = await fs.readFile(file, "utf8");
    await fs.writeFile(file, original.replace('"status":"intent"', '"status":"succeeded"'));
    await assert.rejects(() => ledger.read("run-integrity"), /integrity check failed/);
    await fs.writeFile(file, original.trimEnd());
    await assert.rejects(() => ledger.read("run-integrity"), /incomplete trailing record/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});


test("uncertain operations require explicit reconciliation before terminal resolution", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sofia-operation-ledger-"));
  try {
    const ledger = new FileOperationLedger("reconcile", root);
    const base = {
      runId: "run-reconcile", operationId: "op-reconcile",
      stepId: "step-write", tool: "workspace.write_file",
    };
    await ledger.append({ ...base, status: "intent" });
    await ledger.append({ ...base, status: "started" });
    await ledger.append({ ...base, status: "uncertain" });
    await assert.rejects(
      () => ledger.append({ ...base, status: "succeeded" }),
      /Invalid operation ledger transition/,
    );
    await assert.rejects(
      () => ledger.append({ ...base, status: "reconciled" }),
      /requires an explicit resolution/,
    );
    const resolved = await ledger.append({
      ...base, status: "reconciled", resolution: "confirmed_not_applied",
    });
    assert.equal(resolved.resolution, "confirmed_not_applied");
    assert.deepEqual((await ledger.read(base.runId)).map((record) => record.status), [
      "intent", "started", "uncertain", "reconciled",
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("operation ledger rejects invalid lifecycle transitions", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sofia-operation-ledger-"));
  try {
    const ledger = new FileOperationLedger("invalid-transition", root);
    await assert.rejects(() => ledger.append({
      runId: "run-invalid", operationId: "op-invalid",
      stepId: "step-invalid", tool: "workspace.write_file", status: "succeeded",
    }), /Invalid operation ledger transition/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("reconciliation inspection exposes uncertain operations without replaying them", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sofia-operation-ledger-"));
  try {
    const ledger = new FileOperationLedger("inspect", root);
    const base = {
      runId: "run-inspect", operationId: "op-inspect",
      stepId: "step-inspect", tool: "workspace.write_file",
    };
    await ledger.append({ ...base, status: "intent" });
    await ledger.append({ ...base, status: "started" });
    await ledger.append({ ...base, status: "uncertain" });
    const view = inspectOperationLedger(await ledger.read(base.runId));
    assert.equal(view.length, 1);
    assert.equal(view[0]?.requiresReconciliation, true);
    assert.deepEqual(view[0]?.allowedResolutions, [
      "confirmed_applied", "confirmed_not_applied",
    ]);
    assert.equal((await ledger.read(base.runId)).length, 3);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("operation ledger permits a repeated intent when dispatch never began", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sofia-operation-ledger-"));
  try {
    const ledger = new FileOperationLedger("repeat-intent", root);
    const base = {
      runId: "run-repeat", operationId: "op-repeat",
      stepId: "step-repeat", tool: "workspace.write_file",
    };
    await ledger.append({ ...base, status: "intent" });
    await ledger.append({ ...base, status: "intent" });
    await ledger.append({ ...base, status: "started" });
    assert.deepEqual((await ledger.read(base.runId)).map((record) => record.status), [
      "intent", "intent", "started",
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
