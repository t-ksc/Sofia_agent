import assert from "node:assert/strict";
import test from "node:test";
import { createSofiaApi } from "./server.js";
import { ArmyService } from "../army/army-service.js";
import { ArmyRunService } from "../army/army-run-service.js";
import type { ArmyDefinition, ArmyRepository } from "../army/types.js";
import type { ArmyRunRecord, ArmyRunRepository } from "../army/army-run-types.js";
import type { JobRecord, JobRuntime } from "../brain/job-runtime.js";
import type { CompletionReport } from "../brain/types.js";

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
const completion = (): CompletionReport => ({
  completed: true, state: "completed", summary: "API member complete", changedFiles: [],
  changedFilesKnown: true, verification: [], remainingRisks: [],
  usage: { steps: 1, toolCalls: 0, modelCalls: 1, reservedOrUsedTokens: 10, replans: 0 },
});

test("Army API enforces scopes and owner isolation for definitions and runs", async () => {
  const armyService = new ArmyService(new MemoryArmies());
  const jobs = new Map<string, JobRecord>();
  const runtime = {
    submit: async (input: { task: string; ownerKeyId?: string; sessionKey?: string }) => {
      const id = "job-" + (jobs.size + 1);
      const job = {
        id, status: "completed", task: input.task, ownerKeyId: input.ownerKeyId,
        sessionKey: input.sessionKey, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        result: completion(),
      } as JobRecord;
      jobs.set(id, job);
      return job;
    },
    get: async (id: string) => jobs.get(id),
    list: async () => [...jobs.values()],
    cancel: async () => true,
    resume: async (id: string) => jobs.get(id)!,
  } as unknown as JobRuntime;
  const runs = new ArmyRunService(armyService, new MemoryRuns(), runtime);
  const server = createSofiaApi({
    provider: { generate: async () => ({ text: "unused" }) },
    router: { select: () => ({ id: "test", capabilities: ["fast"], costWeight: 1, latencyWeight: 1, qualityWeight: 1, healthy: true }), markUnhealthy: () => undefined },
    reviewer: { review: async () => ({ approved: true, reason: "unused" }) },
  }, {
    apiKeys: {
      "owner-key": ["army:read", "army:write", "army:execute"],
      "other-key": ["army:read", "army:write", "army:execute"],
      "read-only-key": ["army:read"],
    },
  }, { service: armyService, runs });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const base = "http://127.0.0.1:" + address.port;
  const request = (key: string, path: string, init?: RequestInit) => fetch(base + path, {
    ...init,
    headers: { authorization: "Bearer " + key, ...(init?.headers ?? {}) },
  });
  try {
    const created = await request("owner-key", "/v1/armies", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: "demo", name: "Demo Army", commanderAgentId: "lead",
        agents: [{ id: "lead", role: "commander", name: "Lead", objective: "Plan", capabilityLabels: [] }],
      }),
    });
    assert.equal(created.status, 201);

    const denied = await request("read-only-key", "/v1/armies/demo/execute", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "Run" }),
    });
    assert.equal(denied.status, 403);

    const started = await request("owner-key", "/v1/armies/demo/execute", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "Run" }),
    });
    assert.equal(started.status, 202);
    const payload = await started.json() as { run: { id: string } };

    let finished: { status: string } | undefined;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = await request("owner-key", "/v1/army-runs/" + payload.run.id);
      assert.equal(status.status, 200);
      const value = await status.json() as { run: { status: string } };
      finished = value.run;
      if (finished.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(finished?.status, "completed");
    const hidden = await request("other-key", "/v1/army-runs/" + payload.run.id);
    assert.equal(hidden.status, 404);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
