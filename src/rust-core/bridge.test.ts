import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, chmod, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RustCoreBridge, RustCoreBridgeError } from "./bridge.js";

test("rejects invalid timeout configuration", () => {
  assert.throws(
    () => new RustCoreBridge({ timeoutMs: 0 }),
    (error: unknown) => error instanceof RustCoreBridgeError && error.code === "INVALID_OPTIONS",
  );
});

test("rejects invalid input limit configuration", () => {
  assert.throws(
    () => new RustCoreBridge({ maxInputBytes: 0 }),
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
    maxInputBytes: 16,
  });
  await assert.rejects(
    bridge.analyze("this source is larger than sixteen bytes"),
    (error: unknown) => error instanceof RustCoreBridgeError && error.code === "INPUT_LIMIT",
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


test("spawns the configured executable and parses its JSON response", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sofia-rust-bridge-"));
  const executable = join(directory, "fake-sofia-core");
  try {
    await writeFile(
      executable,
      "#!/usr/bin/env node\nlet input = ''; for await (const chunk of process.stdin) input += chunk; console.log(JSON.stringify({ command: process.argv[2], input: JSON.parse(input) }));\n",
      "utf8",
    );
    await chmod(executable, 0o755);
    const bridge = new RustCoreBridge({ binaryPath: executable });
    const response = await bridge.validate({ task_id: "bridge-test" });
    assert.equal(response.exitCode, 0);
    assert.equal(response.command, "validate");
    assert.deepEqual(response.result, {
      command: "validate",
      input: { task_id: "bridge-test" },
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("preserves structured authorization denials returned with exit code one", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sofia-rust-bridge-deny-"));
  const executable = join(directory, "fake-sofia-core");
  try {
    await writeFile(
      executable,
      "#!/usr/bin/env node\nconsole.log(JSON.stringify({ decision: 'deny_capability' })); process.exitCode = 1;\n",
      "utf8",
    );
    await chmod(executable, 0o755);
    const bridge = new RustCoreBridge({ binaryPath: executable });
    const response = await bridge.authorize({ call: { name: "file.write" } });
    assert.equal(response.exitCode, 1);
    assert.deepEqual(response.result, { decision: "deny_capability" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("invokes the bounded Rust memory-search command", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sofia-rust-memory-bridge-"));
  const executable = join(directory, "fake-sofia-core");
  try {
    await writeFile(
      executable,
      "#!/usr/bin/env node\\nlet input = ''; for await (const chunk of process.stdin) input += chunk; const request = JSON.parse(input); console.log(JSON.stringify({ hits: [{ id: request.records[0].id, score: 1 }] }));\\n",
      "utf8",
    );
    await chmod(executable, 0o755);
    const bridge = new RustCoreBridge({ binaryPath: executable });
    const response = await bridge.memorySearch<{ hits: Array<{ id: string; score: number }> }>({
      query: "project memory",
      records: [{ id: "entry-1", text: "Sofia project memory", tags: ["project"] }],
      limit: 5,
    });
    assert.equal(response.command, "memory-search");
    assert.deepEqual(response.result.hits, [{ id: "entry-1", score: 1 }]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
