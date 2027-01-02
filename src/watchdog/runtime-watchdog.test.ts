import assert from "node:assert/strict";
import test from "node:test";
import type { JobRecord, JobRuntime } from "../brain/job-runtime.js";
import { EventLoopWatchdog } from "./event-loop.js";
import { JobWatchdog } from "./jobs.js";
import { recycleBrowserSessions, registerBrowserSession, unregisterBrowserSession, listBrowserSessions } from "../browser/session-registry.js";

test("event loop watchdog records a stall with fake time", () => {
  let now = 1_000;
  const stalls: number[] = [];
  const watchdog = new EventLoopWatchdog({
    intervalMs: 1_000,
    stallMs: 5_000,
    now: () => now,
    setIntervalFn: ((() => 0) as unknown) as typeof setInterval,
    clearIntervalFn: (() => undefined) as typeof clearInterval,
    onStall: (lagMs) => stalls.push(lagMs),
  });
  watchdog.start();
  now = 2_000;
  watchdog.beat();
  assert.equal(watchdog.status().stallCount, 0);
  now = 10_000;
  watchdog.beat();
  assert.equal(watchdog.status().stallCount, 1);
  assert.ok((stalls[0] ?? 0) >= 5_000);
  watchdog.stop();
});

test("job watchdog resumes a stuck job after the progress window", async () => {
  let now = 1_000;
  const job: JobRecord = {
    id: "job-stuck",
    status: "running",
    createdAt: new Date(1_000).toISOString(),
    updatedAt: new Date(1_000).toISOString(),
    heartbeatAt: new Date(1_000).toISOString(),
    task: "long work",
    snapshot: { completedStepIds: ["a"] } as JobRecord["snapshot"],
  };
  let resumed = 0;
  const runtime = {
    async list() { return [{ ...job }]; },
    async get() { return { ...job }; },
    async recoverInterruptedJobs() {
      const heartbeatAt = Date.parse(job.heartbeatAt ?? job.updatedAt);
      if (job.status === "running" && now - heartbeatAt >= 5_000) job.status = "failed";
      return [{ ...job }];
    },
    async resume() {
      resumed += 1;
      job.status = "running";
      return { ...job };
    },
    async cancel() { return true; },
    async submit() { throw new Error("unused"); },
  } as unknown as JobRuntime;
  const watchdog = new JobWatchdog(runtime, { stuckMs: 5_000, now: () => now });
  await watchdog.sweep();
  assert.equal(resumed, 0);
  now = 7_000;
  const result = await watchdog.sweep();
  assert.equal(result.stuck, 1);
  assert.equal(resumed, 1);
});

test("browser watchdog recycles aged sessions", async () => {
  for (const session of listBrowserSessions()) unregisterBrowserSession(session.id);
  let closed = 0;
  registerBrowserSession({
    id: "old-session",
    launchedAt: 0,
    close: async () => { closed += 1; },
  });
  const recycled = await recycleBrowserSessions({
    maxAgeMs: 1_000,
    maxRssBytes: Number.MAX_SAFE_INTEGER,
    now: 5_000,
    rssBytes: 1,
  });
  assert.equal(recycled, 1);
  assert.equal(closed, 1);
  assert.equal(listBrowserSessions().length, 0);
});
