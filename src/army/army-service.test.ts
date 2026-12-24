import assert from "node:assert/strict";
import test from "node:test";
import { ArmyConflictError, ArmyService, ArmyValidationError } from "./army-service.js";
import type { ArmyDefinition, ArmyRepository } from "./types.js";

class TestRepository implements ArmyRepository {
  private readonly records = new Map<string, ArmyDefinition>();
  private key(owner: string, id: string) { return owner + ":" + id; }
  async create(owner: string, army: ArmyDefinition) {
    const key = this.key(owner, army.id);
    if (this.records.has(key)) throw new Error("duplicate");
    this.records.set(key, structuredClone(army));
  }
  async get(owner: string, id: string) {
    const value = this.records.get(this.key(owner, id));
    return value ? structuredClone(value) : undefined;
  }
  async list(owner: string) {
    return [...this.records.entries()].filter(([key]) => key.startsWith(owner + ":")).map(([, value]) => structuredClone(value));
  }
  async replace(owner: string, army: ArmyDefinition, expected: number) {
    const key = this.key(owner, army.id);
    const current = this.records.get(key);
    if (!current || current.version !== expected) return false;
    this.records.set(key, structuredClone(army));
    return true;
  }
  async archive(owner: string, id: string, expected: number) {
    const key = this.key(owner, id);
    const current = this.records.get(key);
    if (!current || current.version !== expected) return false;
    this.records.delete(key);
    return true;
  }
}

const agent = (id: string, role = "researcher") => ({
  id, role, name: id, objective: "Research assigned task", capabilityLabels: ["research"],
});
const input = () => ({
  id: "army-1", name: "Research Army", commanderAgentId: "commander",
  agents: [agent("commander", "commander"), agent("worker")],
});

test("creates and lists armies within owner scope", async () => {
  const service = new ArmyService(new TestRepository());
  await service.create("owner-a", input());
  assert.equal((await service.list("owner-a")).length, 1);
  assert.equal((await service.list("owner-b")).length, 0);
  assert.equal(await service.get("owner-b", "army-1"), undefined);
});

test("requires commander to be a member and rejects duplicate agent IDs", async () => {
  const service = new ArmyService(new TestRepository());
  await assert.rejects(() => service.create("owner", { ...input(), commanderAgentId: "missing" }), ArmyValidationError);
  await assert.rejects(() => service.create("owner", { ...input(), agents: [agent("commander"), agent("commander")] }), ArmyValidationError);
});

test("updates with optimistic version checks", async () => {
  const service = new ArmyService(new TestRepository());
  await service.create("owner", input());
  const updated = await service.update("owner", "army-1", { expectedVersion: 1, name: "Updated Army" });
  assert.equal(updated.version, 2);
  await assert.rejects(() => service.update("owner", "army-1", { expectedVersion: 1, name: "Stale" }), ArmyConflictError);
});

test("does not treat capability labels as execution grants", async () => {
  const service = new ArmyService(new TestRepository());
  const army = await service.create("owner", {
    ...input(),
    agents: [{ ...agent("commander"), capabilityLabels: ["shell", "network", "destructive"] }],
  });
  assert.deepEqual(army.agents[0]?.capabilityLabels, ["shell", "network", "destructive"]);
  // Labels are stored as user-defined metadata only; no permission gateway is invoked here.
});
