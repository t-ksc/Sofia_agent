import assert from "node:assert/strict";
import test from "node:test";
import { ArmyService } from "./army-service.js";
import { ArmyExecutionService } from "./army-execution.js";
import type { ArmyDefinition, ArmyRepository } from "./types.js";
import type { AgentDependencies } from "../agent/types.js";
import type { CompletionReport } from "../brain/types.js";

class MemoryArmyRepository implements ArmyRepository {
  private readonly records = new Map<string, ArmyDefinition>();
  async create(owner: string, army: ArmyDefinition) { this.records.set(owner + ":" + army.id, structuredClone(army)); }
  async get(owner: string, id: string) { const value = this.records.get(owner + ":" + id); return value ? structuredClone(value) : undefined; }
  async list(owner: string) { return [...this.records.entries()].filter(([key]) => key.startsWith(owner + ":")).map(([, value]) => structuredClone(value)); }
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

function report(completed = true): CompletionReport {
  return {
    completed, state: completed ? "completed" : "failed", summary: completed ? "done" : "failed",
    changedFiles: [], changedFilesKnown: true, verification: [], remainingRisks: [],
    usage: { steps: 1, toolCalls: 0, modelCalls: 1, reservedOrUsedTokens: 10, replans: 0 },
  };
}

async function setup() {
  const service = new ArmyService(new MemoryArmyRepository());
  await service.create("owner-a", {
    id: "army-a", name: "Build team", commanderAgentId: "lead",
    agents: [
      { id: "worker", role: "builder", name: "Worker", objective: "Implement the assigned component", capabilityLabels: ["write"] },
      { id: "lead", role: "commander", name: "Lead", objective: "Coordinate and inspect the result", capabilityLabels: ["planning"] },
    ],
  });
  return service;
}

test("Army execution runs commander first and uses authenticated principal", async () => {
  const armies = await setup();
  const order: string[] = [];
  const createBrain = ((options: { principalId?: string }) => ({
    run: async (input: { task: string }) => {
      assert.equal(options.principalId, "owner-a");
      const agent = input.task.includes("Your name: Lead") ? "lead" : "worker";
      order.push(agent);
      return report();
    },
  })) as unknown as NonNullable<AgentDependencies["brainFactory"]>;
  const execution = new ArmyExecutionService(armies, createBrain);
  const result = await execution.execute("owner-a", "army-a", "Build a component", { signal: new AbortController().signal });
  assert.deepEqual(order, ["lead", "worker"]);
  assert.equal(result.status, "completed");
  assert.equal(result.completedAgents, 2);
});

test("Army execution stops after a failed member and never runs later members", async () => {
  const armies = await setup();
  let calls = 0;
  const createBrain = (() => ({
    run: async () => { calls += 1; return report(false); },
  })) as unknown as NonNullable<AgentDependencies["brainFactory"]>;
  const execution = new ArmyExecutionService(armies, createBrain);
  const result = await execution.execute("owner-a", "army-a", "Build a component", { signal: new AbortController().signal });
  assert.equal(calls, 1);
  assert.equal(result.status, "failed");
  assert.equal(result.completedAgents, 0);
});

test("Army execution refuses cross-owner access and oversized teams", async () => {
  const armies = await setup();
  const createBrain = (() => ({ run: async () => report() })) as unknown as NonNullable<AgentDependencies["brainFactory"]>;
  const execution = new ArmyExecutionService(armies, createBrain, 1);
  await assert.rejects(() => execution.execute("owner-b", "army-a", "task", { signal: new AbortController().signal }));
  await assert.rejects(() => execution.execute("owner-a", "army-a", "task", { signal: new AbortController().signal }));
});
