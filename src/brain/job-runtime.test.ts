import assert from "node:assert/strict";
import test from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { DurableJobRuntime } from "./job-runtime.js";
import type { JobRecord } from "./job-runtime.js";
import type { SofiaBrain } from "./executor.js";

async function waitForJob(
  runtime: DurableJobRuntime,
  id: string,
  predicate: (record: JobRecord) => boolean,
): Promise<JobRecord> {
  return runtime.waitUntil(id, predicate);
}

function waitForChildOutput(
  child: ReturnType<typeof spawn>,
  predicate: (output: string) => boolean,
  read: () => string,
  timeoutMs = 12_000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for child process output: " + read()));
    }, timeoutMs);
    const onData = () => {
      if (predicate(read())) {
        cleanup();
        resolve();
      }
    };
    const onClose = () => {
      cleanup();
      if (predicate(read())) resolve();
      else reject(new Error("Child process exited before the expected output: " + read()));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("close", onClose);
    };
    child.stdout?.on("data", onData);
    child.on("close", onClose);
    onData();
  });
}

test("DurableJobRuntime marks an interrupted persisted job recoverable after restart", async () => {
  const namespace = "job-runtime-restart-" + randomUUID();
  const hangingBrain = {
    run: () => new Promise(() => undefined),
  } as unknown as SofiaBrain;

  const firstRuntime = new DurableJobRuntime(() => hangingBrain, undefined, namespace);
  const submitted = await firstRuntime.submit({ task: "recover after process restart" });

  // Wait until the worker has atomically claimed the job, then simulate a crashed
  // worker by expiring its lease in the persisted record.
  const active = await waitForJob(firstRuntime, submitted.id, (record) => record.status === "running");
  assert.equal(active.status, "running");
  const stateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
  const records = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; leaseExpiresAt?: string }>;
  const saved = records.find((item) => item.id === submitted.id);
  assert.ok(saved);
  saved.leaseExpiresAt = new Date(0).toISOString();
  await writeFile(stateFile + ".test-tmp", JSON.stringify(records, null, 2), "utf8");
  await (await import("node:fs/promises")).rename(stateFile + ".test-tmp", stateFile);

  const restartedRuntime = new DurableJobRuntime(() => hangingBrain, undefined, namespace);
  const recovered = await restartedRuntime.get(submitted.id);

  // A job interrupted before its first checkpoint is resumable: it restarts from the original request.
  assert.equal(recovered?.status, "queued");
  assert.match(recovered?.error ?? "", /interrupted|automatic resume is pending/i);
});

test("DurableJobRuntime auto-resumes an interrupted job from its checkpoint after restart", async () => {
  const namespace = "job-runtime-auto-resume-" + randomUUID();
  const snapshot = {
    version: 1,
    runId: "auto-resume-run-" + randomUUID(),
    task: "search weather",
    understanding: {},
    plan: {},
    acceptanceCriteria: [],
    completedStepIds: ["goto-google"],
    checkpointId: "checkpoint-auto",
    usage: { steps: 1, toolCalls: 1, modelCalls: 1, reservedOrUsedTokens: 0, replans: 0 },
    observations: [],
    diagnoses: [],
    decisions: [],
    recoveryRounds: 0,
    trace: [],
  } as unknown as import("./run-state.js").BrainRunSnapshot;

  const firstRuntime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async () => {
      await onRunSnapshot?.(snapshot);
      await new Promise(() => undefined);
    },
  } as unknown as SofiaBrain), undefined, namespace);
  const submitted = await firstRuntime.submit({ task: snapshot.task });
  const active = await waitForJob(firstRuntime, submitted.id, (record) => Boolean(record.snapshot));
  assert.ok(active.snapshot);
  const stateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
  const records = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; leaseExpiresAt?: string }>;
  const saved = records.find((item) => item.id === submitted.id);
  assert.ok(saved);
  saved.leaseExpiresAt = new Date(0).toISOString();
  await writeFile(stateFile + ".test-tmp", JSON.stringify(records, null, 2), "utf8");
  await (await import("node:fs/promises")).rename(stateFile + ".test-tmp", stateFile);

  let resumed = false;
  const restartedRuntime = new DurableJobRuntime(() => ({
    run: async (input: { resume?: unknown }) => {
      resumed = Boolean(input.resume);
      return { completed: true, state: "completed", summary: "continued" };
    },
  } as unknown as SofiaBrain), undefined, namespace);
  await restartedRuntime.recoverInterruptedJobs();
  const current = await waitForJob(restartedRuntime, submitted.id, (record) => record.status === "completed");
  assert.equal(resumed, true);
  assert.equal(current.status, "completed");
  assert.equal(current.autoResumeAttempts, 1);
});

test("DurableJobRuntime does not auto-replay a non-idempotent in-flight submit after restart", async () => {
  const namespace = "job-runtime-no-replay-" + randomUUID();
  const snapshot = uncertainSnapshot("submit the form", "run-no-replay-" + randomUUID());
  const firstRuntime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async () => {
      await onRunSnapshot?.(snapshot);
      await new Promise(() => undefined);
    },
  } as unknown as SofiaBrain), undefined, namespace);
  const submitted = await firstRuntime.submit({ task: snapshot.task });
  await waitForJob(firstRuntime, submitted.id, (record) => Boolean(record.snapshot));
  const stateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
  const records = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; leaseExpiresAt?: string }>;
  const saved = records.find((item) => item.id === submitted.id);
  assert.ok(saved);
  saved.leaseExpiresAt = new Date(0).toISOString();
  await writeFile(stateFile + ".test-tmp", JSON.stringify(records, null, 2), "utf8");
  await (await import("node:fs/promises")).rename(stateFile + ".test-tmp", stateFile);

  let resumes = 0;
  const restartedRuntime = new DurableJobRuntime(() => ({
    run: async () => {
      resumes += 1;
      return { completed: true, state: "completed" };
    },
  } as unknown as SofiaBrain), undefined, namespace);
  const expireLease = async (): Promise<void> => {
    const latest = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; leaseExpiresAt?: string }>;
    const current = latest.find((item) => item.id === submitted.id);
    if (!current) return;
    current.leaseExpiresAt = new Date(0).toISOString();
    await writeFile(stateFile + ".test-tmp", JSON.stringify(latest, null, 2), "utf8");
    await (await import("node:fs/promises")).rename(stateFile + ".test-tmp", stateFile);
  };
  await expireLease();
  await restartedRuntime.recoverInterruptedJobs();
  let recovered = await restartedRuntime.get(submitted.id);
  if (recovered?.status !== "reconciling") {
    // The original worker may still heartbeat and restore the lease. Re-expire
    // it, then wait for the recovery event instead of a fixed poll window.
    await expireLease();
    recovered = await waitForJob(restartedRuntime, submitted.id, (record) => record.status === "reconciling");
  }
  assert.equal(recovered?.status, "reconciling");
  assert.equal(resumes, 0);
});


test("DurableJobRuntime cancels an active run and persists the terminal state", async () => {
  const namespace = "job-runtime-cancel-" + randomUUID();
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const brain = {
    run: async ({ signal }: { signal?: AbortSignal }) => {
      started();
      if (!signal) throw new Error("Runtime did not pass an abort signal");
      if (signal.aborted) return { completed: false, state: "cancelled" };
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { completed: false, state: "cancelled" };
    },
  } as unknown as SofiaBrain;

  const runtime = new DurableJobRuntime(() => brain, undefined, namespace);
  const submitted = await runtime.submit({ task: "cancel an active run" });
  await running;
  assert.equal(await runtime.cancel(submitted.id), true);

  const finalRecord = await waitForJob(runtime, submitted.id, (record) => record.status === "cancelled");
  assert.equal(finalRecord.status, "cancelled");

  const restartedRuntime = new DurableJobRuntime(() => brain, undefined, namespace);
  assert.equal((await restartedRuntime.get(submitted.id))?.status, "cancelled");
});

test("DurableJobRuntime resumes a job without a saved checkpoint by restarting the original request", async () => {
  const namespace = "job-runtime-no-checkpoint-" + randomUUID();
  const tasks: string[] = [];
  let calls = 0;
  const brain = {
    run: async (input: { task: string; resume?: unknown }) => {
      calls += 1;
      tasks.push(input.task);
      assert.equal(input.resume, undefined);
      return calls === 1
        ? { completed: false, state: "failed" }
        : { completed: true, state: "completed", summary: "restarted" };
    },
  } as unknown as SofiaBrain;
  const runtime = new DurableJobRuntime(() => brain, undefined, namespace);
  const submitted = await runtime.submit({ task: "no checkpoint available" });

  // submit() starts execution asynchronously; wait until the run has settled before
  // asserting that resume rejects for a missing checkpoint rather than a live run.
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "failed");
  assert.equal(current.status, "failed");
  const resumed = await runtime.resume(submitted.id);
  assert.equal(resumed.status, "completed");
  assert.deepEqual(tasks, ["no checkpoint available", "no checkpoint available"]);
});


test("DurableJobRuntime resumes a saved checkpoint and passes it to the brain", async () => {
  const namespace = "job-runtime-resume-" + randomUUID();
  const { DurableJobRuntime: Runtime } = await import("./job-runtime.js");
  const snapshot = {
    version: 1,
    runId: "resume-run-" + randomUUID(),
    task: "resume checkpoint",
    understanding: {},
    plan: {},
    acceptanceCriteria: [],
    completedStepIds: ["step-1"],
    checkpointId: "checkpoint-1",
    usage: { steps: 1, toolCalls: 0, modelCalls: 1, reservedOrUsedTokens: 0, replans: 0 },
    observations: [],
    diagnoses: [],
    decisions: [],
    recoveryRounds: 0,
    trace: [],
  } as unknown as import("./run-state.js").BrainRunSnapshot;

  let calls = 0;
  let receivedResume: import("./run-state.js").BrainRunSnapshot | undefined;
  const runtime = new Runtime(({ onRunSnapshot }) => ({
    run: async (input: { resume?: import("./run-state.js").BrainRunSnapshot }) => {
      calls += 1;
      if (input.resume) {
        receivedResume = input.resume;
        return { completed: true, state: "completed" };
      }
      await onRunSnapshot?.(snapshot);
      return { completed: false, state: "failed" };
    },
  } as unknown as SofiaBrain), undefined, namespace);

  const submitted = await runtime.submit({ task: "resume checkpoint" });
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "failed");

  assert.equal(current.status, "failed");
  assert.equal(current.snapshot?.checkpointId, "checkpoint-1");

  const resumed = await runtime.resume(submitted.id);
  assert.ok(resumed, "job execution should release its controller before resume");
  assert.equal(resumed.status, "completed");
  assert.equal(calls, 2);
  assert.equal(receivedResume?.checkpointId, "checkpoint-1");
  assert.equal((await runtime.get(submitted.id))?.status, "completed");
  assert.equal((await runtime.list()).find((item) => item.id === submitted.id)?.status, "completed");
});

test("DurableJobRuntime reserves the resume lock before asynchronous job lookup", async () => {
  const namespace = "job-runtime-resume-lock-" + randomUUID();
  const runtime = new DurableJobRuntime(() => ({
    run: async () => ({ completed: true, state: "completed" }),
  } as unknown as SofiaBrain), undefined, namespace);

  const results = await Promise.allSettled([
    runtime.resume("missing-job"),
    runtime.resume("missing-job"),
  ]);

  assert.equal(results.filter((result) => result.status === "rejected").length, 2);
  const errors = results
    .filter((result): result is PromiseRejectedResult => result.status === "rejected")
    .map((result) => result.reason instanceof Error ? result.reason.message : String(result.reason));
  assert.equal(errors.filter((message) => message === "Unknown job").length, 1);
  assert.equal(errors.filter((message) => message === "Job is already being resumed").length, 1);
});



test("DurableJobRuntime prevents two callers from executing the same checkpoint concurrently", async () => {
  const namespace = "job-runtime-duplicate-resume-" + randomUUID();
  const snapshot = {
    version: 1,
    runId: "duplicate-resume-" + randomUUID(),
    task: "duplicate resume",
    understanding: {},
    plan: {},
    acceptanceCriteria: [],
    completedStepIds: [],
    checkpointId: "duplicate-checkpoint",
    usage: { steps: 0, toolCalls: 0, modelCalls: 0, reservedOrUsedTokens: 0, replans: 0 },
    observations: [],
    diagnoses: [],
    decisions: [],
    recoveryRounds: 0,
    trace: [],
  } as unknown as import("./run-state.js").BrainRunSnapshot;

  let callCount = 0;
  let resumed!: () => void;
  const resumeStarted = new Promise<void>((resolve) => { resumed = resolve; });
  let release!: () => void;
  const releaseResume = new Promise<void>((resolve) => { release = resolve; });
  const runtime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async (input: { resume?: import("./run-state.js").BrainRunSnapshot }) => {
      callCount += 1;
      if (!input.resume) {
        await onRunSnapshot?.(snapshot);
        return { completed: false, state: "failed" };
      }
      resumed();
      await releaseResume;
      return { completed: true, state: "completed" };
    },
  } as unknown as SofiaBrain), undefined, namespace);

  const submitted = await runtime.submit({ task: "duplicate resume" });
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "failed");
  assert.equal(current.status, "failed");
  assert.equal(current.snapshot?.checkpointId, snapshot.checkpointId);

  const first = runtime.resume(submitted.id);
  await resumeStarted;
  await assert.rejects(
    () => runtime.resume(submitted.id),
    /already being resumed/i,
  );
  assert.equal(callCount, 2, "only one resumed brain execution should start");
  release();
  const result = await first;
  assert.equal(result.status, "completed");
  assert.equal(callCount, 2);
});

test("DurableJobRuntime rejects resume for a cancelled job even when a checkpoint exists", async () => {
  const namespace = "job-runtime-cancelled-resume-" + randomUUID();
  let started!: () => void;
  const running = new Promise<void>((resolve) => { started = resolve; });
  const snapshot = {
    version: 1,
    runId: "cancelled-resume-" + randomUUID(),
    task: "cancelled checkpoint",
    understanding: {},
    plan: {},
    acceptanceCriteria: [],
    completedStepIds: [],
    checkpointId: "cancelled-checkpoint",
    usage: { steps: 0, toolCalls: 0, modelCalls: 0, reservedOrUsedTokens: 0, replans: 0 },
    observations: [],
    diagnoses: [],
    decisions: [],
    recoveryRounds: 0,
    trace: [],
  } as unknown as import("./run-state.js").BrainRunSnapshot;

  const brain = {
    run: async ({ signal }: { signal?: AbortSignal }) => {
      started();
      if (!signal) throw new Error("Runtime did not pass an abort signal");
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { completed: false, state: "cancelled" };
    },
  } as unknown as SofiaBrain;
  const runtime = new DurableJobRuntime(({ onRunSnapshot }) => {
    void onRunSnapshot?.(snapshot);
    return brain;
  }, undefined, namespace);

  const submitted = await runtime.submit({ task: "cancelled checkpoint" });
  await running;
  assert.equal(await runtime.cancel(submitted.id), true);
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "cancelled");
  assert.equal(current.status, "cancelled");
  assert.ok(current.snapshot, "cancelled job should retain its checkpoint");
  await assert.rejects(() => runtime.resume(submitted.id), /cancelled jobs cannot be resumed/i);
});

test("DurableJobRuntime preserves a resumable embedded checkpoint when the snapshot store fails", async () => {
  const namespace = "job-runtime-snapshot-store-failure-" + randomUUID();
  const snapshot = {
    version: 1,
    runId: "snapshot-fallback-" + randomUUID(),
    task: "checkpoint fallback",
    understanding: {},
    plan: {},
    acceptanceCriteria: [],
    completedStepIds: ["step-1"],
    checkpointId: "embedded-fallback-checkpoint",
    usage: { steps: 1, toolCalls: 0, modelCalls: 1, reservedOrUsedTokens: 0, replans: 0 },
    observations: [],
    diagnoses: [],
    decisions: [],
    recoveryRounds: 0,
    trace: [],
  } as unknown as import("./run-state.js").BrainRunSnapshot;
  const unavailableStore = {
    async save() { throw new Error("snapshot disk unavailable"); },
    async load() { return undefined; },
    async delete() {},
  };
  const runtime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async () => {
      await onRunSnapshot?.(snapshot);
      return { completed: false, state: "failed" };
    },
  } as unknown as SofiaBrain), unavailableStore, namespace);

  const submitted = await runtime.submit({ task: "checkpoint fallback" });
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "failed");
  assert.equal(current.status, "failed");
  assert.equal(current.snapshot?.checkpointId, snapshot.checkpointId);

  const restarted = new DurableJobRuntime(() => ({
    run: async () => ({ completed: false, state: "failed" }),
  } as unknown as SofiaBrain), unavailableStore, namespace);
  const recovered = await restarted.get(submitted.id);
  assert.equal(recovered?.snapshot?.checkpointId, snapshot.checkpointId);
});


test("DurableJobRuntime recovers a persisted running job across an actual Node.js process restart", async () => {
  const namespace = "job-runtime-real-process-restart-" + randomUUID();
  const startScript = `
    import { DurableJobRuntime } from "./src/brain/job-runtime.ts";
    const namespace = ${JSON.stringify(namespace)};
    const runtime = new DurableJobRuntime(() => ({
      run: async () => new Promise(() => undefined),
    }), undefined, namespace);
    const job = await runtime.submit({ task: "recover across process restart" });
    await runtime.waitUntil(job.id, (record) => record.status === "running");
    process.stdout.write(job.id);
  `;
  const start = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", startScript], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(start.status, 0, start.stderr || "first worker should exit cleanly");
  const jobId = start.stdout.trim();
  assert.ok(jobId, "first worker should print the persisted job ID");

  const recoveryStateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
  const recoveryRecords = JSON.parse(await readFile(recoveryStateFile, "utf8")) as Array<{ id: string; leaseExpiresAt?: string }>;
  const interrupted = recoveryRecords.find((item) => item.id === jobId);
  assert.ok(interrupted);
  interrupted.leaseExpiresAt = new Date(0).toISOString();
  await writeFile(recoveryStateFile + ".test-tmp", JSON.stringify(recoveryRecords, null, 2), "utf8");
  await (await import("node:fs/promises")).rename(recoveryStateFile + ".test-tmp", recoveryStateFile);

  const recoverScript = `
    import { DurableJobRuntime } from "./src/brain/job-runtime.ts";
    const runtime = new DurableJobRuntime(() => ({
      run: async () => ({ completed: true, state: "completed" }),
    }), undefined, ${JSON.stringify(namespace)});
    const job = await runtime.get(${JSON.stringify(jobId)});
    process.stdout.write(JSON.stringify({ status: job?.status, error: job?.error }));
  `;
  const recovered = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", recoverScript], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(recovered.status, 0, recovered.stderr || "recovery worker should exit cleanly");
  const record = JSON.parse(recovered.stdout) as { status?: string; error?: string };
  assert.equal(record.status, "queued");
  assert.match(record.error ?? "", /interrupted|automatic resume is pending/i);
});


test("DurableJobRuntime stores job state with owner-only file permissions on POSIX", async () => {
  const namespace = "job-runtime-private-state-" + randomUUID();
  const runtime = new DurableJobRuntime(() => ({
    run: async () => new Promise(() => undefined),
  } as unknown as SofiaBrain), undefined, namespace);
  const submitted = await runtime.submit({ task: "private persisted job" });
  await waitForJob(runtime, submitted.id, (record) => record.status === "running");

  const file = path.join(
    os.tmpdir(),
    "sofia-agents-jobs",
    createHash("sha256").update(namespace).digest("hex") + ".json",
  );
  try {
    if (process.platform !== "win32") {
      assert.equal((await stat(file)).mode & 0o777, 0o600, "job state must not be readable by other local users");
    }
  } finally {
    await rm(file, { force: true });
  }
});


test("DurableJobRuntime resumes a saved checkpoint after a real process restart", async () => {
  const namespace = "job-runtime-resume-real-restart-" + randomUUID();
  const startScript = `
    import { DurableJobRuntime } from "./src/brain/job-runtime.ts";
    const namespace = ${JSON.stringify(namespace)};
    const checkpointId = "restart-checkpoint";
    const snapshot = {
      version: 1,
      runId: "run-" + checkpointId,
      task: "resume after process restart",
      understanding: {},
      plan: {},
      acceptanceCriteria: [],
      completedStepIds: ["step-1"],
      checkpointId,
      usage: { steps: 1, toolCalls: 0, modelCalls: 1, reservedOrUsedTokens: 0, replans: 0 },
      observations: [],
      diagnoses: [],
      decisions: [],
      recoveryRounds: 0,
      trace: [],
    };
    const runtime = new DurableJobRuntime(({ onRunSnapshot }) => ({
      run: async () => {
        await onRunSnapshot(snapshot);
        return new Promise(() => undefined);
      },
    }), undefined, namespace);
    const job = await runtime.submit({ task: "resume after process restart" });
    await runtime.waitUntil(job.id, (record) => record.snapshot?.checkpointId === checkpointId);
    process.stdout.write(job.id);
  `;
  const started = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", startScript], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(started.status, 0, started.stderr || "checkpoint worker should exit cleanly");
  const jobId = started.stdout.trim();
  assert.ok(jobId, "checkpoint worker should print its job ID");

  const resumeStateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
  const resumeRecords = JSON.parse(await readFile(resumeStateFile, "utf8")) as Array<{ id: string; leaseExpiresAt?: string }>;
  const resumable = resumeRecords.find((item) => item.id === jobId);
  assert.ok(resumable);
  resumable.leaseExpiresAt = new Date(0).toISOString();
  await writeFile(resumeStateFile + ".test-tmp", JSON.stringify(resumeRecords, null, 2), "utf8");
  await (await import("node:fs/promises")).rename(resumeStateFile + ".test-tmp", resumeStateFile);

  const resumeScript = `
    import { DurableJobRuntime } from "./src/brain/job-runtime.ts";
    const runtime = new DurableJobRuntime(() => ({
      run: async (input) => ({
        completed: Boolean(input.resume),
        state: input.resume ? "completed" : "failed",
        output: input.resume?.checkpointId,
      }),
    }), undefined, ${JSON.stringify(namespace)});
    const job = await runtime.resume(${JSON.stringify(jobId)});
    process.stdout.write(JSON.stringify({ status: job.status, checkpointId: job.result?.output }));
  `;
  const resumed = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", resumeScript], {
    cwd: process.cwd(),
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(resumed.status, 0, resumed.stderr || "resume worker should exit cleanly");
  const result = JSON.parse(resumed.stdout) as { status?: string; checkpointId?: string };
  assert.equal(result.status, "completed");
  assert.equal(result.checkpointId, "restart-checkpoint");
});


test("DurableJobRuntime preserves concurrent submissions from independent runtime instances", async () => {
  const namespace = "job-runtime-concurrent-workers-" + randomUUID();
  const runtimes = Array.from({ length: 12 }, () => new DurableJobRuntime(() => ({
    run: async () => new Promise(() => undefined),
  } as unknown as SofiaBrain), undefined, namespace));

  const submitted = await Promise.all(runtimes.map((runtime, index) =>
    runtime.submit({ task: "concurrent worker submission " + index }),
  ));
  const reader = new DurableJobRuntime(() => ({
    run: async () => new Promise(() => undefined),
  } as unknown as SofiaBrain), undefined, namespace);
  const persisted = await reader.list();
  const persistedIds = new Set(persisted.map((record) => record.id));

  assert.equal(persisted.length, submitted.length, "no job records should be lost to concurrent read-modify-write");
  for (const job of submitted) assert.ok(persistedIds.has(job.id), "missing persisted job " + job.id);

  const file = path.join(
    os.tmpdir(),
    "sofia-agents-jobs",
    createHash("sha256").update(namespace).digest("hex") + ".json",
  );
  await rm(file, { force: true });
  await rm(file + ".lock", { force: true });
});


test("DurableJobRuntime preserves submissions from separate Node.js processes", async () => {
  const namespace = "job-runtime-process-concurrency-" + randomUUID();
  const workerCount = 4;
  const jobsPerWorker = 4;
  const workerScript = `
    import { DurableJobRuntime } from "./src/brain/job-runtime.ts";
    const namespace = ${JSON.stringify(namespace)};
    const runtime = new DurableJobRuntime(() => ({
      run: async () => new Promise(() => undefined),
    }), undefined, namespace);
    const jobs = await Promise.all(Array.from({ length: ${jobsPerWorker} }, (_, index) =>
      runtime.submit({ task: "process worker " + process.pid + " job " + index }),
    ));
    process.stdout.write(JSON.stringify(jobs.map((job) => job.id)));
  `;

  const runWorker = () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", workerScript], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error(stderr || `worker exited with code ${code}`));
        return;
      }
      resolve(stdout);
    });
  });

  const workerOutputs = await Promise.all(Array.from({ length: workerCount }, runWorker));
  const submittedIds = workerOutputs.flatMap((output) => JSON.parse(output) as string[]);
  const reader = new DurableJobRuntime(() => ({
    run: async () => new Promise(() => undefined),
  } as unknown as SofiaBrain), undefined, namespace);
  const persisted = await reader.list();
  const persistedIds = new Set(persisted.map((record) => record.id));

  assert.equal(submittedIds.length, workerCount * jobsPerWorker);
  assert.equal(persisted.length, submittedIds.length, "cross-process writes must not lose job records");
  for (const id of submittedIds) assert.ok(persistedIds.has(id), "missing job submitted by child process " + id);

  const file = path.join(
    os.tmpdir(),
    "sofia-agents-jobs",
    createHash("sha256").update(namespace).digest("hex") + ".json",
  );
  await rm(file, { force: true });
  await rm(file + ".lock", { force: true });
});


test("DurableJobRuntime admits only one resumed execution across separate processes", async () => {
  const namespace = "job-runtime-single-claim-" + randomUUID();
  const markerFile = path.join(os.tmpdir(), namespace + ".started");
  const snapshot = {
    version: 1,
    runId: "lease-test-" + randomUUID(),
    task: "prove single worker claim",
    understanding: {},
    plan: {},
    acceptanceCriteria: [],
    completedStepIds: [],
    checkpointId: "lease-checkpoint",
    usage: { steps: 0, toolCalls: 0, modelCalls: 0, reservedOrUsedTokens: 0, replans: 0 },
    observations: [],
    diagnoses: [],
    decisions: [],
    recoveryRounds: 0,
    trace: [],
  } as unknown as import("./run-state.js").BrainRunSnapshot;

  const seedRuntime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async () => {
      await onRunSnapshot?.(snapshot);
      return { completed: false, state: "failed" };
    },
  } as unknown as SofiaBrain), undefined, namespace);
  const seeded = await seedRuntime.submit({ task: "prove single worker claim" });
  const seedRecord = await waitForJob(seedRuntime, seeded.id, (record) => record.status === "failed");
  assert.equal(seedRecord.status, "failed");
  assert.equal(seedRecord.snapshot?.checkpointId, snapshot.checkpointId);

  const workerScript = `
    import { appendFile } from "node:fs/promises";
    import { DurableJobRuntime } from "./src/brain/job-runtime.ts";
    const runtime = new DurableJobRuntime(() => ({
      run: async (input) => {
        if (!input.resume) throw new Error("expected a resume checkpoint");
        await appendFile(${JSON.stringify(markerFile)}, process.pid + "\\n");
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { completed: true, state: "completed" };
      },
    }), undefined, ${JSON.stringify(namespace)});
    try {
      const result = await runtime.resume(${JSON.stringify(seeded.id)});
      process.stdout.write(JSON.stringify({ status: result.status }));
    } catch (error) {
      process.stdout.write(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    }
  `;

  const runWorker = () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", workerScript], {
      cwd: process.cwd(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      if (code !== 0) reject(new Error(stderr || `worker exited with code ${code}`));
      else resolve(stdout);
    });
  });

  try {
    const results = await Promise.all([runWorker(), runWorker()]);
    const started = (await readFile(markerFile, "utf8")).trim().split("\n").filter(Boolean);
    assert.equal(started.length, 1, "only one process may execute the same checkpoint");
    assert.equal(results.filter((result) => JSON.parse(result).status === "completed").length, 1);
    assert.equal(results.filter((result) => JSON.parse(result).status !== "completed").length, 1);
  } finally {
    const stateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
    await rm(stateFile, { force: true });
    await rm(stateFile + ".lock", { force: true });
    await rm(markerFile, { force: true });
  }
});


test("DurableJobRuntime serializes competing stale-lock reclamation without losing jobs", async () => {
  const namespace = "job-runtime-stale-lock-reclaim-" + randomUUID();
  const stateDirectory = path.join(os.tmpdir(), "sofia-agents-jobs");
  const stateFile = path.join(stateDirectory, createHash("sha256").update(namespace).digest("hex") + ".json");
  const lockFile = stateFile + ".lock";
  const reclaimFile = lockFile + ".reclaim";
  await mkdir(stateDirectory, { recursive: true });
  await Promise.all([
    rm(stateFile, { force: true }),
    rm(lockFile, { force: true }),
    rm(reclaimFile, { force: true }),
  ]);
  await writeFile(lockFile, JSON.stringify({
    token: "stale-test-owner",
    pid: 0,
    hostname: os.hostname(),
    createdAt: Date.now() - 180_000,
  }), { encoding: "utf8", mode: 0o600 });

  const runtimes = Array.from({ length: 8 }, () => new DurableJobRuntime(() => ({
    run: async () => { throw new Error("expected test worker failure"); },
  } as unknown as SofiaBrain), undefined, namespace));

  try {
    const submitted = await Promise.all(runtimes.map((runtime, index) =>
      runtime.submit({ task: "stale-lock reclaim submission " + index }),
    ));
    assert.equal(submitted.length, 8);

    await Promise.all(submitted.map((job, index) =>
      waitForJob(runtimes[index]!, job.id, (record) => ["failed", "completed", "cancelled"].includes(record.status)),
    ));
    const persisted = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; status: string }>;
    let lockExists = false;
    let reclaimExists = false;
    try { await stat(lockFile); lockExists = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    try { await stat(reclaimFile); reclaimExists = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const locksReleased = !lockExists && !reclaimExists;

    assert.equal(persisted.length, submitted.length, "concurrent reclaimers must not lose job records");
    assert.deepEqual(new Set(persisted.map((record) => record.id)), new Set(submitted.map((job) => job.id)));
    assert.ok(locksReleased, "all state writes and stale-lock reclamation must finish before cleanup");
  } finally {
    await Promise.all([
      rm(stateFile, { force: true }),
      rm(lockFile, { force: true }),
      rm(reclaimFile, { force: true }),
    ]);
  }
});


test("DurableJobRuntime redacts credential-shaped values from persisted and reloaded jobs", async () => {
  const root = await (await import("node:fs/promises")).mkdtemp(path.join(os.tmpdir(), "sofia-job-redaction-"));
  const previousRoot = process.env.SOFIA_STATE_DIR;
  process.env.SOFIA_STATE_DIR = root;
  const namespace = "job-redaction-" + randomUUID();
  const secret = "ghp_" + "B".repeat(36);
  const brain = {
    run: async () => ({ completed: true, state: "completed", summary: "result token=" + secret }),
  } as unknown as SofiaBrain;
  try {
    const runtime = new DurableJobRuntime(() => brain, undefined, namespace);
    const submitted = await runtime.submit({ task: "task token=" + secret });
    assert.ok(!JSON.stringify(submitted).includes(secret), "submit response must redact credential-shaped task content");
    assert.equal(submitted.leaseOwnerToken, undefined, "submit response must not expose lease ownership");
    const record = await waitForJob(runtime, submitted.id, (job) => job.status === "completed");
    assert.equal(record.status, "completed");
    const file = path.join(root, "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
    const persisted = await readFile(file, "utf8");
    assert.ok(!persisted.includes(secret), "persisted job file must not contain credential-shaped values");

    const restarted = new DurableJobRuntime(() => brain, undefined, namespace);
    const loaded = await restarted.get(submitted.id);
    assert.ok(loaded);
    assert.ok(!JSON.stringify(loaded).includes(secret), "reloaded job data must remain redacted");
  } finally {
    if (previousRoot === undefined) delete process.env.SOFIA_STATE_DIR;
    else process.env.SOFIA_STATE_DIR = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});


test("DurableJobRuntime cross-process cancellation aborts the active lease owner", async () => {
  const root = await (await import("node:fs/promises")).mkdtemp(path.join(os.tmpdir(), "sofia-job-cross-cancel-"));
  const previousRoot = process.env.SOFIA_STATE_DIR;
  process.env.SOFIA_STATE_DIR = root;
  const namespace = "cross-process-cancel-" + randomUUID();
  const script = `
    import { DurableJobRuntime } from "./src/brain/job-runtime.js";
    const namespace = ${JSON.stringify(namespace)};
    const brain = {
      run: async ({ signal }) => {
        process.stdout.write("started\\n");
        await new Promise((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", resolve, { once: true });
        });
        process.stdout.write("observed-abort\\n");
        return { completed: true, state: "completed", summary: "late result must be discarded after cross-process cancellation" };
      },
    };
    const runtime = new DurableJobRuntime(() => brain, undefined, namespace);
    const job = await runtime.submit({ task: "cross-process cancellation" });
    process.stdout.write("job:" + job.id + "\\n");
    const keepAlive = setInterval(() => {}, 1000);
    const record = await runtime.waitUntil(job.id, (current) => ["cancelled", "completed", "failed"].includes(current.status));
    clearInterval(keepAlive);
    process.stdout.write("final:" + (record?.status ?? "missing") + "\\n");
    process.exitCode = record?.status === "cancelled" ? 0 : 1;
  `;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, SOFIA_STATE_DIR: root },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { output += chunk; });
  child.stderr.on("data", (chunk: string) => { errors += chunk; });
  try {
    await waitForChildOutput(child, (text) => text.includes("started\n") && /job:([0-9a-f-]+)/i.test(text), () => output);
    assert.ok(output.includes("started\n"), "child worker must acquire its lease before cancellation: " + errors + " stdout=" + output);
    const jobId = /job:([0-9a-f-]+)/i.exec(output)?.[1];
    assert.ok(jobId, "child worker must report its job ID");
    const canceller = new DurableJobRuntime(() => ({
      run: async () => ({ completed: false, state: "failed", summary: "unused" }),
    } as unknown as SofiaBrain), undefined, namespace);
    assert.equal(await canceller.cancel(jobId), true);
    await waitForChildOutput(child, (text) => text.includes("final:cancelled\n"), () => output);
    if (child.exitCode === null) {
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
    if (child.exitCode === null) {
      child.kill();
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
    assert.ok(output.includes("observed-abort\n"), "active worker must observe cancellation from another process");
    assert.ok(output.includes("final:cancelled\n"), "cancelled state must remain terminal even if the brain returns a late success");
    const persisted = await canceller.get(jobId);
    assert.equal(persisted?.status, "cancelled");
    assert.equal(persisted?.result, undefined, "late success must not overwrite a durable cancellation");
    assert.equal(child.exitCode, 0, errors || output);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
    if (previousRoot === undefined) delete process.env.SOFIA_STATE_DIR;
    else process.env.SOFIA_STATE_DIR = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});


test("DurableJobRuntime never reclaims an old lock owned by another host", async () => {
  const root = path.join(os.tmpdir(), "sofia-job-foreign-lock-" + randomUUID());
  const previousRoot = process.env.SOFIA_STATE_DIR;
  process.env.SOFIA_STATE_DIR = root;
  const namespace = "job-runtime-foreign-host-lock-" + randomUUID();
  const stateDirectory = path.join(root, "sofia-agents-jobs");
  const stateFile = path.join(stateDirectory, createHash("sha256").update(namespace).digest("hex") + ".json");
  const lockFile = stateFile + ".lock";
  await mkdir(stateDirectory, { recursive: true });

  try {
    await writeFile(lockFile, JSON.stringify({
      token: "remote-owner-token",
      pid: 12345,
      hostname: "another-host-that-may-still-be-running",
      createdAt: Date.now() - 180_000,
    }), { encoding: "utf8", mode: 0o600 });

    const runtime = new DurableJobRuntime(() => ({
      run: async () => { throw new Error("the job must not start while a foreign lock exists"); },
    } as unknown as SofiaBrain), undefined, namespace);

    await assert.rejects(
      runtime.submit({ task: "must fail closed on foreign-host lock" }),
      /belongs to another host/,
    );
    const lock = JSON.parse(await readFile(lockFile, "utf8")) as { token?: string };
    assert.equal(lock.token, "remote-owner-token", "foreign lock must not be deleted based on age");
  } finally {
    if (previousRoot === undefined) delete process.env.SOFIA_STATE_DIR;
    else process.env.SOFIA_STATE_DIR = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});


test("DurableJobRuntime redacts secrets before writing snapshots to the separate RunStore", async () => {
  const root = await (await import("node:fs/promises")).mkdtemp(path.join(os.tmpdir(), "sofia-job-runstore-redaction-"));
  const previousRoot = process.env.SOFIA_STATE_DIR;
  process.env.SOFIA_STATE_DIR = root;
  const namespace = "job-runstore-redaction-" + randomUUID();
  const stateDirectory = path.join(root, "sofia-agents-jobs");
  const stateFile = path.join(stateDirectory, createHash("sha256").update(namespace).digest("hex") + ".json");
  const lockFile = stateFile + ".lock";
  const secret = "ghp_" + "C".repeat(36);
  let savedSnapshot: import("./run-state.js").BrainRunSnapshot | undefined;
  const runStore = {
    save: async (snapshot: import("./run-state.js").BrainRunSnapshot) => { savedSnapshot = snapshot; },
    // Simulate a legacy RunStore file written before snapshot redaction existed.
    load: async () => snapshot,
    delete: async () => undefined,
  };
  const snapshot = {
    version: 1,
    runId: "redaction-run-" + randomUUID(),
    task: "task token=" + secret,
    understanding: {},
    plan: {},
    acceptanceCriteria: [],
    completedStepIds: [],
    checkpointId: "checkpoint-redaction",
    usage: { steps: 0, toolCalls: 0, modelCalls: 0, reservedOrUsedTokens: 0, replans: 0 },
    observations: [],
    diagnoses: [],
    decisions: [],
    recoveryRounds: 0,
    trace: [],
  } as unknown as import("./run-state.js").BrainRunSnapshot;
  try {
    const runtime = new DurableJobRuntime(({ onRunSnapshot }) => ({
      run: async () => {
        await onRunSnapshot?.(snapshot);
        return { completed: false, state: "failed" };
      },
    } as unknown as SofiaBrain), runStore, namespace);
    const submitted = await runtime.submit({ task: "task token=" + secret });
    const record = await waitForJob(runtime, submitted.id, (job) => job.status === "failed");
    assert.equal(record.status, "failed");
    assert.ok(record);
    assert.ok(!JSON.stringify(record).includes(secret), "public job reads must redact credential-shaped content");
    assert.equal(record.leaseOwnerToken, undefined, "public job reads must not expose lease ownership");
    assert.ok(savedSnapshot);
    assert.ok(!JSON.stringify(savedSnapshot).includes(secret), "separate checkpoint store must receive redacted data");
    assert.ok(!JSON.stringify(record.snapshot).includes(secret), "job record must not retain the unredacted checkpoint");
    const listed = await runtime.list();
    assert.ok(!JSON.stringify(listed).includes(secret), "job listings must redact credential-shaped content");
    assert.ok(listed.every((job) => job.leaseOwnerToken === undefined), "job listings must not expose lease ownership");

    // get() may observe the in-memory terminal status just before the final
    // atomic state write and lock cleanup finish. Wait for the durable terminal
    // record and lock release before removing the temporary state directory.
    await waitForJob(runtime, submitted.id, (job) => job.status === "failed");
    const persisted = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; status: string }>;
    const durableTerminal = persisted.some((job) => job.id === submitted.id && job.status === "failed");
    let lockReleased = false;
    try { await stat(lockFile); }
    catch (error) { lockReleased = (error as NodeJS.ErrnoException).code === "ENOENT"; }
    assert.ok(durableTerminal && lockReleased, "job state write and lock cleanup must finish before test cleanup");
  } finally {
    if (previousRoot === undefined) delete process.env.SOFIA_STATE_DIR;
    else process.env.SOFIA_STATE_DIR = previousRoot;
    await rm(root, { recursive: true, force: true });
  }
});


test("DurableJobRuntime preserves the selected model route on submitted jobs", async () => {
  const namespace = "job-runtime-model-route-" + randomUUID();
  let selectedRoute: string | undefined;
  const brain = {
    run: async () => ({ completed: true, state: "completed" }),
  } as unknown as SofiaBrain;
  const runtime = new DurableJobRuntime((options) => {
    selectedRoute = options.modelRouteId;
    return brain;
  }, undefined, namespace);

  const submitted = await runtime.submit({ task: "run with selected model", modelRouteId: "coding" });
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "completed");

  assert.equal(selectedRoute, "coding");
  assert.equal(current?.modelRouteId, "coding");
  assert.equal(current?.status, "completed");
});

function uncertainSnapshot(task: string, runId: string): import("./run-state.js").BrainRunSnapshot {
  return {
    version: 1,
    runId,
    task,
    understanding: {
      objective: task, constraints: [], assumptions: [],
      requiredCapabilities: ["browser"], requiredTools: ["browser.click"],
      risk: "medium", successCriteria: ["form submitted"], ambiguities: [],
    },
    plan: {
      strategy: "initial",
      reason: "Submit",
      steps: [{
        id: "submit-form",
        objective: "Submit the form",
        dependencies: [],
        call: { tool: "browser.click", input: { page_id: "page-1", selector: "button.pay", textTarget: "Purchase" } },
      }],
    },
    acceptanceCriteria: [],
    completedStepIds: [],
    inFlightStepIds: ["submit-form"],
    checkpointId: "checkpoint-uncertain",
    usage: { steps: 1, toolCalls: 1, modelCalls: 0, reservedOrUsedTokens: 0, replans: 0 },
    observations: [],
    diagnoses: [],
    decisions: [],
    recoveryRounds: 0,
    trace: [],
  };
}

test("DurableJobRuntime persists reconciling when a Brain run ends with unresolved in-flight side effects", async () => {
  const namespace = "job-runtime-reconciling-" + randomUUID();
  const snapshot = uncertainSnapshot("open example", "run-reconciling-" + randomUUID());
  const runtime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async () => {
      await onRunSnapshot?.(snapshot);
      return {
        completed: false,
        state: "failed",
        summary: "Browser navigation remains uncertain",
        remainingRisks: ["navigation acknowledgement missing"],
        verification: [],
        usage: { steps: 1, toolCalls: 1, modelCalls: 0 },
      };
    },
  } as unknown as SofiaBrain), undefined, namespace);

  const submitted = await runtime.submit({ task: snapshot.task });
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "reconciling");
  assert.equal(current.status, "reconciling");
  assert.deepEqual(current.snapshot?.inFlightStepIds, ["submit-form"]);
  assert.match(current.error ?? "", /reconciliation/i);

  const restarted = new DurableJobRuntime(() => ({
    run: async () => { throw new Error("restart must not execute a reconciling job automatically"); },
  } as unknown as SofiaBrain), undefined, namespace);
  const recovered = await restarted.get(submitted.id);
  assert.equal(recovered?.status, "reconciling");
  assert.deepEqual(recovered?.snapshot?.inFlightStepIds, ["submit-form"]);
});

test("DurableJobRuntime resume of a reconciling job does not drop the in-flight guard", async () => {
  const namespace = "job-runtime-reconciling-resume-" + randomUUID();
  const snapshot = uncertainSnapshot("open example", "run-reconciling-resume-" + randomUUID());
  let resumeSawInFlight = false;
  const runtime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async (input: { resume?: import("./run-state.js").BrainRunSnapshot }) => {
      if (input.resume) {
        resumeSawInFlight = (input.resume.inFlightStepIds ?? []).includes("submit-form");
        return {
          completed: false,
          state: "failed",
          summary: "still uncertain",
          remainingRisks: ["observation did not confirm navigation"],
          verification: [],
          usage: { steps: 1, toolCalls: 1, modelCalls: 0 },
        };
      }
      await onRunSnapshot?.(snapshot);
      return {
        completed: false,
        state: "failed",
        summary: "uncertain",
        remainingRisks: ["uncertain"],
        verification: [],
        usage: { steps: 1, toolCalls: 1, modelCalls: 0 },
      };
    },
  } as unknown as SofiaBrain), undefined, namespace);

  const submitted = await runtime.submit({ task: snapshot.task });
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "reconciling");
  assert.equal(current.status, "reconciling");

  const resumed = await runtime.resume(submitted.id);
  assert.equal(resumeSawInFlight, true, "resume must present the durable in-flight marker to Brain");
  assert.equal(resumed.status, "reconciling");
  assert.deepEqual((await runtime.get(submitted.id))?.snapshot?.inFlightStepIds, ["submit-form"]);
});

test("DurableJobRuntime marks an expired running job reconciling when the snapshot still has in-flight steps", async () => {
  const namespace = "job-runtime-reconciling-lease-" + randomUUID();
  const snapshot = uncertainSnapshot("open example", "run-reconciling-lease-" + randomUUID());
  const hangingBrain = {
    run: async ({ }: { signal?: AbortSignal },) => new Promise(() => undefined),
  } as unknown as SofiaBrain;
  const firstRuntime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async () => {
      await onRunSnapshot?.(snapshot);
      return hangingBrain.run({} as never);
    },
  } as unknown as SofiaBrain), undefined, namespace);
  const submitted = await firstRuntime.submit({ task: snapshot.task });

  const active = await waitForJob(firstRuntime, submitted.id, (record) =>
    record.status === "running" && Boolean(record.snapshot?.inFlightStepIds?.includes("submit-form")));
  assert.equal(active.status, "running");
  const stateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
  const records = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; leaseExpiresAt?: string; snapshot?: { inFlightStepIds?: string[] } }>;
  const saved = records.find((item) => item.id === submitted.id);
  assert.ok(saved);
  assert.deepEqual(saved.snapshot?.inFlightStepIds, ["submit-form"]);
  saved.leaseExpiresAt = new Date(0).toISOString();
  await writeFile(stateFile + ".test-tmp", JSON.stringify(records, null, 2), "utf8");
  await (await import("node:fs/promises")).rename(stateFile + ".test-tmp", stateFile);

  const restartedRuntime = new DurableJobRuntime(() => hangingBrain, undefined, namespace);
  const recovered = await restartedRuntime.get(submitted.id);
  assert.equal(recovered?.status, "reconciling");
  assert.match(recovered?.error ?? "", /unconfirmed|reconcil/i);
});

test("DurableJobRuntime automatically resumes reconciling jobs through Brain snapshot reconciliation", async () => {
  const namespace = "job-runtime-auto-reconcile-" + randomUUID();
  const snapshot = uncertainSnapshot("submit the form", "run-auto-reconcile-" + randomUUID());
  const firstRuntime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async () => {
      await onRunSnapshot?.(snapshot);
      return {
        completed: false,
        state: "failed",
        summary: "Browser action outcome is uncertain",
        remainingRisks: ["Needs fresh page observation"],
        verification: [],
        usage: { steps: 1, toolCalls: 1, modelCalls: 0 },
      };
    },
  } as unknown as SofiaBrain), undefined, namespace);
  const submitted = await firstRuntime.submit({ task: snapshot.task });
  const paused = await waitForJob(firstRuntime, submitted.id, (record) => record.status === "reconciling");
  assert.equal(paused.status, "reconciling");

  let resumedWithSnapshot = false;
  const restartedRuntime = new DurableJobRuntime(() => ({
    run: async (input: { resume?: import("./run-state.js").BrainRunSnapshot }) => {
      resumedWithSnapshot = Boolean(input.resume?.inFlightStepIds?.includes("submit-form"));
      return {
        completed: true,
        state: "completed",
        summary: "Fresh page evidence confirmed the requested outcome.",
        remainingRisks: [],
        verification: [],
        usage: { steps: 2, toolCalls: 2, modelCalls: 0 },
      };
    },
  } as unknown as SofiaBrain), undefined, namespace);

  const scheduled = await restartedRuntime.recoverInterruptedJobs();
  assert.equal(scheduled.length, 1);
  const completed = await waitForJob(restartedRuntime, submitted.id, (record) => record.status === "completed");
  assert.equal(resumedWithSnapshot, true, "Brain must receive the original in-flight marker for reconciliation");
  assert.equal(completed.status, "completed");
  assert.equal(completed.autoResumeAttempts, 1);
});

test("DurableJobRuntime does not mark idempotent navigation in-flight as reconciling", async () => {
  const namespace = "job-runtime-nav-retry-" + randomUUID();
  const snapshot = uncertainSnapshot("open google", "run-nav-" + randomUUID());
  snapshot.plan.steps = [{
    id: "goto-google",
    objective: "Open Google",
    dependencies: [],
    call: { tool: "browser.goto", input: { pageId: "page-1", url: "https://google.com" } },
  }];
  snapshot.inFlightStepIds = ["goto-google"];
  const runtime = new DurableJobRuntime(({ onRunSnapshot }) => ({
    run: async () => {
      await onRunSnapshot?.(snapshot);
      return {
        completed: false,
        state: "failed",
        summary: "Navigation will be retried",
        remainingRisks: ["goto interrupted"],
        verification: [],
        usage: { steps: 1, toolCalls: 1, modelCalls: 0 },
      };
    },
  } as unknown as SofiaBrain), undefined, namespace);
  const submitted = await runtime.submit({ task: snapshot.task });
  const current = await waitForJob(runtime, submitted.id, (record) => record.status === "failed" || record.status === "reconciling");
  assert.equal(current.status, "failed");
});

test("DurableJobRuntime auto-restarts a job interrupted before its first checkpoint from the original request", async () => {
  const namespace = "job-runtime-no-checkpoint-resume-" + randomUUID();
  const hangingBrain = { run: () => new Promise(() => undefined) } as unknown as SofiaBrain;
  const firstRuntime = new DurableJobRuntime(() => hangingBrain, undefined, namespace);
  const submitted = await firstRuntime.submit({ task: "สภาพอากาศฉะเชิงเทราล่าสุด" });
  await waitForJob(firstRuntime, submitted.id, (record) => record.status === "running");
  const stateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
  const records = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; leaseExpiresAt?: string; snapshot?: unknown }>;
  const saved = records.find((item) => item.id === submitted.id);
  assert.ok(saved);
  assert.equal(saved.snapshot, undefined);
  saved.leaseExpiresAt = new Date(0).toISOString();
  await writeFile(stateFile + ".test-tmp", JSON.stringify(records, null, 2), "utf8");
  await (await import("node:fs/promises")).rename(stateFile + ".test-tmp", stateFile);

  const runs: Array<{ task: string; resumed: boolean }> = [];
  const restartedRuntime = new DurableJobRuntime(() => ({
    run: async (input: { task: string; resume?: unknown }) => {
      runs.push({ task: input.task, resumed: Boolean(input.resume) });
      return { completed: true, state: "completed", summary: "restarted from original request" };
    },
  } as unknown as SofiaBrain), undefined, namespace);
  await restartedRuntime.recoverInterruptedJobs();
  const current = await waitForJob(restartedRuntime, submitted.id, (record) => record.status === "completed");
  assert.equal(current.status, "completed");
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.task, "สภาพอากาศฉะเชิงเทราล่าสุด");
  assert.equal(runs[0]?.resumed, false);
});

test("DurableJobRuntime marks in-flight jobs resumable on graceful shutdown before the lease expires", async () => {
  const namespace = "job-runtime-shutdown-" + randomUUID();
  const firstRuntime = new DurableJobRuntime(() => ({ run: () => new Promise(() => undefined) } as unknown as SofiaBrain), undefined, namespace);
  const submitted = await firstRuntime.submit({ task: "shutdown during deploy" });
  await waitForJob(firstRuntime, submitted.id, (record) => record.status === "running");
  const marked = await firstRuntime.prepareForShutdown();
  assert.deepEqual(marked, [submitted.id]);
  const stateFile = path.join(os.tmpdir(), "sofia-agents-jobs", createHash("sha256").update(namespace).digest("hex") + ".json");
  const records = JSON.parse(await readFile(stateFile, "utf8")) as Array<{ id: string; status: string; leaseExpiresAt?: string }>;
  const saved = records.find((item) => item.id === submitted.id);
  assert.equal(saved?.status, "queued");
  assert.equal(saved?.leaseExpiresAt, undefined);

  let executions = 0;
  const restartedRuntime = new DurableJobRuntime(() => ({
    run: async () => {
      executions += 1;
      return { completed: true, state: "completed", summary: "resumed after shutdown" };
    },
  } as unknown as SofiaBrain), undefined, namespace);
  await restartedRuntime.recoverInterruptedJobs();
  const current = await waitForJob(restartedRuntime, submitted.id, (record) => record.status === "completed");
  assert.equal(current.status, "completed");
  assert.equal(executions, 1);
});
