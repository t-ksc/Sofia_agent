import assert from "node:assert/strict";
import test from "node:test";
import { ArmyService } from "./army-service.js";
import { ArmyExecutionService } from "./army-execution.js";
import type { ArmyDefinition, ArmyRepository } from "./types.js";
import type { AgentDependencies } from "../agent/types.js";
import type { CompletionReport } from "../brain/types.js";

class MemoryRepository implements ArmyRepository {
  private records = new Map<string, ArmyDefinition>();
  async create(owner: string, army: ArmyDefinition) { this.records.set(owner + ":" + army.id, structuredClone(army)); }
  async get(owner: string, id: string) { const item = this.records.get(owner + ":" + id); return item ? structuredClone(item) : undefined; }
  async list(owner: string) { return [...this.records.entries()].filter(([key]) => key.startsWith(owner + ":")).map(([, item]) => structuredClone(item)); }
  async replace(owner: string, army: ArmyDefinition, expectedVersion: number) {
    const key = owner + ":" + army.id, current = this.records.get(key);
    if (!current || current.version !== expectedVersion) return false;
    this.records.set(key, structuredClone(army)); return true;
  }
  async archive(owner: string, id: string, expectedVersion: number) {
    const key = owner + ":" + id, current = this.records.get(key);
    if (!current || current.version !== expectedVersion) return false;
    this.records.delete(key); return true;
  }
}
const makeReport = (completed = true): CompletionReport => ({
  completed, state: completed ? "completed" : "failed", summary: completed ? "ok" : "failed",
  changedFiles: [], changedFilesKnown: true, verification: [], remainingRisks: [],
  usage: { steps: 1, toolCalls: 0, modelCalls: 1, reservedOrUsedTokens: 10, replans: 0 },
});
async function createArmy() {
  const service = new ArmyService(new MemoryRepository());
  await service.create("owner-1", { id: "army", name: "Test", commanderAgentId: "lead", agents: [
    { id: "worker", role: "builder", name: "Worker", objective: "Build", capabilityLabels: ["write"] },
    { id: "lead", role: "commander", name: "Lead", objective: "Coordinate", capabilityLabels: ["plan"] },
  ] });
  return service;
}
test("execution runs commander first with the authenticated owner", async () => {
  const armies = await createArmy(), order: string[] = [];
  const factory = ((options: { principalId?: string }) => ({ run: async (input: { task: string; context?: string }) => {
    assert.equal(options.principalId, "owner-1");
    if (input.task.includes("Your name: Lead")) {
      order.push("lead");
      assert.match(input.task, /produce a concise execution plan/i);
      assert.match(input.task, /cannot inspect future member results/i);
    } else {
      order.push("worker");
      assert.match(input.task, /use the commander plan and prior member reports/i);
      assert.match(input.context ?? "", /"summary":"ok"/);
    }
    return makeReport();
  } })) as unknown as NonNullable<AgentDependencies["brainFactory"]>;
  const result = await new ArmyExecutionService(armies, factory).execute("owner-1", "army", "Do work", { signal: new AbortController().signal });
  assert.deepEqual(order, ["lead", "worker"]);
  assert.equal(result.status, "completed");
});
test("execution halts on first unsuccessful Brain report", async () => {
  const armies = await createArmy(); let calls = 0;
  const factory = (() => ({ run: async () => { calls += 1; return makeReport(false); } })) as unknown as NonNullable<AgentDependencies["brainFactory"]>;
  const result = await new ArmyExecutionService(armies, factory).execute("owner-1", "army", "Do work", { signal: new AbortController().signal });
  assert.equal(calls, 1);
  assert.equal(result.status, "failed");
});
test("execution enforces owner isolation and member cap", async () => {
  const armies = await createArmy();
  const factory = (() => ({ run: async () => makeReport() })) as unknown as NonNullable<AgentDependencies["brainFactory"]>;
  const service = new ArmyExecutionService(armies, factory, 1);
  await assert.rejects(() => service.execute("other", "army", "Do work", { signal: new AbortController().signal }));
  await assert.rejects(() => service.execute("owner-1", "army", "Do work", { signal: new AbortController().signal }));
});