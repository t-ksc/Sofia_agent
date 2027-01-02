import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import type { JobRecord, JobRuntime } from "../brain/job-runtime.js";
import { AssistantScheduler } from "./assistant-scheduler.js";
import { shouldNotifyMonitor, readMonitorObservation } from "./evaluate-monitor.js";
import { FileAssistantStore, MemoryAssistantStore } from "./store.js";
import type { AssistantDestination } from "./store.js";

const destination: AssistantDestination = {
  platform: "discord",
  channelId: "222222222222222222",
  ownerKeyId: "discord:111",
};

function runtimeStub(options: {
  jobs?: Map<string, JobRecord>;
  result?: string;
} = {}): JobRuntime & { submitted: string[] } {
  const jobs = options.jobs ?? new Map<string, JobRecord>();
  const submitted: string[] = [];
  return {
    submitted,
    async submit(input) {
      const id = "job-" + (submitted.length + 1);
      submitted.push(input.task);
      const record: JobRecord = {
        id,
        status: "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        task: input.task,
        result: { summary: options.result ?? "done" } as JobRecord["result"],
      };
      jobs.set(id, record);
      return record;
    },
    async get(id) { return jobs.get(id); },
    async resume() { throw new Error("unused"); },
    async cancel() { return true; },
    async list() { return [...jobs.values()]; },
  };
}

test("schedules persist under SOFIA_STATE_DIR and survive a new store instance", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sofia-schedules-"));
  const previous = process.env.SOFIA_STATE_DIR;
  process.env.SOFIA_STATE_DIR = root;
  try {
    const runtime = runtimeStub();
    const first = new AssistantScheduler(runtime, { store: new FileAssistantStore(), pollIntervalMs: 10 });
    const created = await first.createSchedule({
      kind: "cron",
      task: "สรุปข่าว",
      timeZone: "Asia/Bangkok",
      cron: "0 7 * * *",
      summary: "daily",
    }, destination);
    const second = new AssistantScheduler(runtime, { store: new FileAssistantStore(), pollIntervalMs: 10 });
    const listed = await second.list(destination.ownerKeyId);
    assert.equal(listed.schedules.length, 1);
    assert.equal(listed.schedules[0]?.id, created.id);
    assert.equal(listed.schedules[0]?.task, "สรุปข่าว");
  } finally {
    if (previous === undefined) delete process.env.SOFIA_STATE_DIR;
    else process.env.SOFIA_STATE_DIR = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("missed runs inside the catch-up window execute once", async () => {
  const store = new MemoryAssistantStore();
  const runtime = runtimeStub();
  let now = new Date("2026-10-17T00:00:00.000Z");
  const scheduler = new AssistantScheduler(runtime, {
    store,
    now: () => now,
    catchUpWindowMs: 6 * 60 * 60_000,
    pollIntervalMs: 10,
  });
  const created = await scheduler.createSchedule({
    kind: "cron",
    task: "check X",
    timeZone: "UTC",
    cron: "0 9 * * *",
    summary: "daily",
  }, destination);
  await store.transact((state) => {
    const schedule = state.schedules.find((item) => item.id === created.id);
    if (schedule) schedule.nextRunAt = "2026-10-17T01:00:00.000Z";
  });
  now = new Date("2026-10-17T03:00:00.000Z");
  await scheduler.tick();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(runtime.submitted.length, 1);
  const listed = await scheduler.list(destination.ownerKeyId);
  assert.ok(Date.parse(listed.schedules[0]!.nextRunAt) > now.getTime());
});

test("missed runs outside the catch-up window are skipped", async () => {
  const store = new MemoryAssistantStore();
  const runtime = runtimeStub();
  let now = new Date("2026-10-17T00:00:00.000Z");
  const scheduler = new AssistantScheduler(runtime, {
    store,
    now: () => now,
    catchUpWindowMs: 60 * 60_000,
    pollIntervalMs: 10,
  });
  const created = await scheduler.createSchedule({
    kind: "cron",
    task: "check X",
    timeZone: "UTC",
    cron: "0 9 * * *",
    summary: "daily",
  }, destination);
  await store.transact((state) => {
    const schedule = state.schedules.find((item) => item.id === created.id);
    if (schedule) schedule.nextRunAt = "2026-10-16T01:00:00.000Z";
  });
  now = new Date("2026-10-17T03:00:00.000Z");
  await scheduler.tick();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(runtime.submitted.length, 0);
});

test("monitor notifications are deduped until the observation changes", () => {
  const monitor = { kind: "threshold" as const, threshold: 100, comparator: "lt" as const };
  const first = readMonitorObservation(monitor, JSON.stringify({ conditionMet: true, observation: "BTC 90", value: 90 }));
  assert.equal(shouldNotifyMonitor(monitor, first, {}), true);
  assert.equal(shouldNotifyMonitor(monitor, first, { lastHash: first.hash, lastConditionMet: true, lastNotifiedHash: first.hash }), false);
  const changed = readMonitorObservation(monitor, JSON.stringify({ conditionMet: true, observation: "BTC 80", value: 80 }));
  assert.equal(shouldNotifyMonitor(monitor, changed, { lastHash: first.hash, lastConditionMet: true, lastNotifiedHash: first.hash }), true);
  const changeMonitor = { kind: "change" as const };
  const baseline = readMonitorObservation(changeMonitor, "homepage v1");
  assert.equal(shouldNotifyMonitor(changeMonitor, baseline, {}), false);
  const updated = readMonitorObservation(changeMonitor, "homepage v2");
  assert.equal(shouldNotifyMonitor(changeMonitor, updated, { lastHash: baseline.hash }), true);
  assert.equal(shouldNotifyMonitor(changeMonitor, updated, { lastHash: updated.hash, lastNotifiedHash: updated.hash }), false);
});

test("pause and unschedule are owner scoped", async () => {
  const scheduler = new AssistantScheduler(runtimeStub(), { store: new MemoryAssistantStore(), pollIntervalMs: 10 });
  const created = await scheduler.createSchedule({
    kind: "once",
    task: "Reminder",
    timeZone: "Asia/Bangkok",
    runAt: "2026-10-18T02:00:00.000Z",
    summary: "once",
  }, destination);
  assert.equal(await scheduler.setStatus(created.id, "other", "paused"), undefined);
  const paused = await scheduler.setStatus(created.id, destination.ownerKeyId, "paused");
  assert.equal(paused && "status" in paused ? paused.status : "", "paused");
  assert.equal(await scheduler.remove(created.id, destination.ownerKeyId), true);
  assert.equal((await scheduler.list(destination.ownerKeyId)).schedules.length, 0);
});
