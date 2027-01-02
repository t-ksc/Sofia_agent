import assert from "node:assert/strict";
import test from "node:test";
import type { JobRecord, JobRuntime } from "../brain/job-runtime.js";
import type { CompletionReport } from "../brain/types.js";
import { ArmyService } from "./army-service.js";
import { ArmyRunService } from "./army-run-service.js";
import type { ArmyRunRecord, ArmyRunRepository } from "./army-run-types.js";
import type { ArmyDefinition, ArmyRepository } from "./types.js";

class MemoryArmies implements ArmyRepository {
  private readonly records = new Map<string, ArmyDefinition>();
  async create(owner: string, army: ArmyDefinition) { this.records.set(owner + ":" + army.id, structuredClone(army)); }
  async get(owner: string, id: string) { const value = this.records.get(owner + ":" + id); return value ? structuredClone(value) : undefined; }
  async list(owner: string) { return [...this.records.entries()].filter(([key]) => key.startsWith(owner + ":")).map(([, value]) => structuredClone(value)); }
  async replace(owner: string, army: ArmyDefinition, expected: number) {
    const key = owner + ":" + army.id, current = this.records.get(key);
    if (!current || current.version !== expected) return false;
    this.records.set(key, structuredClone(army)); return true;
  }
  async archive(owner: string, id: string, expected: number) {
    const key = owner + ":" + id, current = this.records.get(key);
    if (!current || current.version !== expected) return false;
    this.records.delete(key); return true;
  }
}
class MemoryRuns implements ArmyRunRepository {
  private readonly records = new Map<string, ArmyRunRecord>();
  async create(record: ArmyRunRecord) { this.records.set(record.ownerId + ":" + record.id, structuredClone(record)); }
  async get(owner: string, id: string) { const value = this.records.get(owner + ":" + id); return value ? structuredClone(value) : undefined; }
  async list(owner: string) { return [...this.records.values()].filter((value) => value.ownerId === owner).map((value) => structuredClone(value)); }
  async listPending() { return [...this.records.values()].filter((value) => value.status === "queued" || value.status === "running").map((value) => structuredClone(value)); }
  async replace(record: ArmyRunRecord, expected: number) {
    const key = record.ownerId + ":" + record.id, current = this.records.get(key);
    if (!current || current.version !== expected) return false;
    this.records.set(key, structuredClone(record)); return true;
  }
}
const report = (): CompletionReport => ({
  completed: true, state: "completed", summary: "member finished", changedFiles: [],
  changedFilesKnown: true, verification: [], remainingRisks: [],
  usage: { steps: 1, toolCalls: 0, modelCalls: 1, reservedOrUsedTokens: 10, replans: 0 },
});
async function waitFor(service: ArmyRunService, owner: string, id: string, status: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const run = await service.get(owner, id);
    if (run?.status === status) return run;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Army run did not reach " + status);
}
test("Army coordinator submits each member through JobRuntime in commander-first order", async () => {
  const armyStore = new MemoryArmies();
  const armies = new ArmyService(armyStore);
  await armies.create("owner-1", { id: "army", name: "Test", commanderAgentId: "lead", agents: [
    { id: "worker", role: "builder", name: "Worker", objective: "Build", capabilityLabels: ["write"] },
    { id: "lead", role: "commander", name: "Lead", objective: "Plan", capabilityLabels: ["plan"] },
  ] });
  const jobs = new Map<string, JobRecord>();
  const order: string[] = [];
  const runtime = {
    submit: async (input: { task: string; ownerKeyId?: string; sessionKey?: string }) => {
      const id = "job-" + (jobs.size + 1);
      const name = input.task.match(/Your name: (.+)/)?.[1] ?? "unknown";
      order.push(name);
      const job = {
        id, status: "completed", task: input.task, ownerKeyId: input.ownerKeyId,
        sessionKey: input.sessionKey, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        result: report(),
      } as JobRecord;
      jobs.set(id, job);
      return job;
    },
    get: async (id: string) => jobs.get(id),
    list: async () => [...jobs.values()],
    cancel: async () => true,
    resume: async (id: string) => jobs.get(id)!,
  } as unknown as JobRuntime;
  const service = new ArmyRunService(armies, new MemoryRuns(), runtime);
  const accepted = await service.start("owner-1", "army", "Build a feature");
  const completed = await waitFor(service, "owner-1", accepted.id, "completed");
  assert.deepEqual(order, ["Lead", "Worker"]);
  assert.equal(completed.reports.length, 2);
  assert.equal(completed.reports[0]?.summary, "member finished");
  assert.equal(await service.get("other-owner", accepted.id), undefined);
});

test("Army coordinator rejects execution beyond its bounded member limit", async () => {
  const armies = new ArmyService(new MemoryArmies());
  await armies.create("owner-1", {
    id: "large", name: "Large", commanderAgentId: "a0",
    agents: Array.from({ length: 1_001 }, (_, index) => ({
      id: "a" + index, role: "worker", name: "Agent " + index,
      objective: "Work", capabilityLabels: [],
    })),
  });
  const runtime = { submit: async () => { throw new Error("must not submit"); }, get: async () => undefined, list: async () => [], cancel: async () => false, resume: async () => { throw new Error("unused"); } } as unknown as JobRuntime;
  const service = new ArmyRunService(armies, new MemoryRuns(), runtime);
  await assert.rejects(() => service.start("owner-1", "large", "Do work"), /execution limit of 1000/);
});

test("Army coordinator recovers a queued parent run after process restart", async () => {
  const armies = new ArmyService(new MemoryArmies());
  const created = await armies.create("owner-1", {
    id: "recoverable", name: "Recoverable", commanderAgentId: "lead",
    agents: [{ id: "lead", role: "commander", name: "Lead", objective: "Resume work", capabilityLabels: [] }],
  });
  const repository = new MemoryRuns();
  const now = new Date().toISOString();
  const pending: ArmyRunRecord = {
    id: "parent-run", ownerId: "owner-1", armyId: created.id,
    armySnapshot: structuredClone(created), task: "Continue safely",
    status: "queued", currentAgentIndex: 0, reports: [], version: 1,
    createdAt: now, updatedAt: now,
  };
  await repository.create(pending);
  const jobs = new Map<string, JobRecord>();
  const runtime = {
    submit: async (input: { task: string; ownerKeyId?: string; sessionKey?: string }) => {
      const id = "recovered-child";
      const job = {
        id, status: "completed", task: input.task, ownerKeyId: input.ownerKeyId,
        sessionKey: input.sessionKey, createdAt: now, updatedAt: now, result: report(),
      } as JobRecord;
      jobs.set(id, job);
      return job;
    },
    get: async (id: string) => jobs.get(id),
    list: async () => [...jobs.values()],
    cancel: async () => true,
    resume: async (id: string) => jobs.get(id)!,
  } as unknown as JobRuntime;
  const service = new ArmyRunService(armies, repository, runtime);
  await service.recover();
  const completed = await waitFor(service, "owner-1", pending.id, "completed");
  assert.equal(completed.reports.length, 1);
  assert.equal(completed.reports[0]?.jobId, "recovered-child");
});

test("cancelling a parent while a child is being submitted cancels the orphan child", async () => {
  const armies = new ArmyService(new MemoryArmies());
  await armies.create("owner-1", {
    id: "race", name: "Race", commanderAgentId: "lead",
    agents: [{ id: "lead", role: "commander", name: "Lead", objective: "Work", capabilityLabels: [] }],
  });
  const repository = new MemoryRuns();
  let resolveSubmit: ((job: JobRecord) => void) | undefined;
  let signalSubmitStarted: (() => void) | undefined;
  const submitStarted = new Promise<void>((resolve) => { signalSubmitStarted = resolve; });
  let cancelledChild = false;
  const runtime = {
    list: async () => [],
    submit: async (input: { task: string; ownerKeyId?: string; sessionKey?: string }) => {
      signalSubmitStarted?.();
      return new Promise<JobRecord>((resolve) => { resolveSubmit = resolve; });
    },
    get: async () => undefined,
    cancel: async () => { cancelledChild = true; return true; },
    resume: async () => { throw new Error("unused"); },
  } as unknown as JobRuntime;
  const service = new ArmyRunService(armies, repository, runtime);
  const accepted = await service.start("owner-1", "race", "Cancel during submit");
  await submitStarted;
  assert.equal(await service.cancel("owner-1", accepted.id), true);
  resolveSubmit?.({
    id: "child-orphan", status: "running", task: "work",
    ownerKeyId: "owner-1", sessionKey: "army:" + accepted.id + ":race:lead",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  for (let attempt = 0; attempt < 100 && !cancelledChild; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(cancelledChild, true);
  assert.equal((await service.get("owner-1", accepted.id))?.status, "cancelled");
});

test("Army recovery re-dispatches an existing queued child job", async () => {
  const armies = new ArmyService(new MemoryArmies());
  const created = await armies.create("owner-1", {
    id: "queued-recovery", name: "Queued recovery", commanderAgentId: "lead",
    agents: [{ id: "lead", role: "commander", name: "Lead", objective: "Continue", capabilityLabels: [] }],
  });
  const repository = new MemoryRuns();
  const now = new Date().toISOString();
  const parent: ArmyRunRecord = {
    id: "parent-queued", ownerId: "owner-1", armyId: created.id,
    armySnapshot: structuredClone(created), task: "Continue after restart",
    status: "running", currentAgentIndex: 0, currentJobId: "queued-child",
    reports: [], version: 1, createdAt: now, updatedAt: now,
  };
  await repository.create(parent);
  const queued: JobRecord = {
    id: "queued-child", status: "queued", task: "persisted task", ownerKeyId: "owner-1",
    sessionKey: "army:parent-queued:army-1:lead", createdAt: now, updatedAt: now,
  };
  let resumeCalls = 0;
  const completed: JobRecord = { ...queued, status: "completed", result: report() };
  const runtime = {
    get: async () => queued,
    list: async () => [queued],
    submit: async () => { throw new Error("recovery should reuse the queued child"); },
    cancel: async () => true,
    resume: async () => { resumeCalls += 1; return completed; },
  } as unknown as JobRuntime;
  const service = new ArmyRunService(armies, repository, runtime);
  await service.recover();
  const finished = await waitFor(service, "owner-1", parent.id, "completed");
  assert.equal(resumeCalls, 1);
  assert.equal(finished.reports[0]?.jobId, "queued-child");
});


test("Army coordinator expands nested armies and respects declared agent dependencies", async () => {
  const armies = new ArmyService(new MemoryArmies());
  await armies.create("owner-1", {
    id: "child", name: "Child department", commanderAgentId: "child-lead",
    agents: [
      { id: "child-specialist", role: "analyst", name: "Child Specialist", objective: "Analyze the result", capabilityLabels: ["analysis"], dependsOnAgentIds: ["child-lead"] },
      { id: "child-lead", role: "commander", name: "Child Lead", objective: "Plan child work", capabilityLabels: ["planning"] },
    ],
  });
  await armies.create("owner-1", {
    id: "root", name: "Root Army", commanderAgentId: "root-lead",
    agents: [
      { id: "root-worker", role: "builder", name: "Root Worker", objective: "Build", capabilityLabels: ["write"] },
      { id: "root-lead", role: "commander", name: "Root Lead", objective: "Coordinate", capabilityLabels: ["planning"] },
    ],
    childArmyIds: ["child"],
  });
  const jobs = new Map<string, JobRecord>();
  const order: string[] = [];
  const runtime = {
    submit: async (input: { task: string; ownerKeyId?: string; sessionKey?: string }) => {
      const id = "nested-job-" + (jobs.size + 1);
      const name = input.task.match(/Your name: (.+)/)?.[1] ?? "unknown";
      order.push(name);
      const job = {
        id, status: "completed", task: input.task, ownerKeyId: input.ownerKeyId,
        sessionKey: input.sessionKey, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        result: report(),
      } as JobRecord;
      jobs.set(id, job);
      return job;
    },
    get: async (id: string) => jobs.get(id),
    list: async () => [...jobs.values()],
    cancel: async () => true,
    resume: async (id: string) => jobs.get(id)!,
  } as unknown as JobRuntime;
  const service = new ArmyRunService(armies, new MemoryRuns(), runtime);
  const accepted = await service.start("owner-1", "root", "Complete the nested work");
  const finished = await waitFor(service, "owner-1", accepted.id, "completed");
  assert.deepEqual(order, ["Root Lead", "Root Worker", "Child Lead", "Child Specialist"]);
  assert.equal(finished.executionPlan?.length, 4);
  assert.equal(finished.reports.length, 4);
  assert.equal(finished.reports[2]?.armyId, "child");
});
