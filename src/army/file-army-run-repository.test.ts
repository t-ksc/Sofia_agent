import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { FileArmyRunRepository } from "./file-army-run-repository.js";
import type { ArmyRunRecord } from "./army-run-types.js";
import type { ArmyDefinition } from "./types.js";

function record(ownerId: string, id: string): ArmyRunRecord {
  const now = new Date().toISOString();
  const armySnapshot: ArmyDefinition = {
    id: "army", name: "Army", description: "", commanderAgentId: "lead",
    agents: [{ id: "lead", role: "commander", name: "Lead", objective: "Plan", capabilityLabels: [] }],
    childArmyIds: [], schemaVersion: 1, version: 1, createdAt: now, updatedAt: now,
  };
  return {
    id, ownerId, armyId: "army", armySnapshot, task: "Build safely",
    status: "queued", currentAgentIndex: 0, reports: [],
    version: 1, createdAt: now, updatedAt: now,
  };
}

test("file Army run repository scopes owners and enforces optimistic versions", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sofia-army-runs-"));
  try {
    const repository = new FileArmyRunRepository(root);
    const initial = record("owner-a", "run-a");
    await repository.create(initial);
    assert.equal((await repository.get("owner-b", "run-a")), undefined);
    assert.equal((await repository.list("owner-a")).length, 1);
    assert.equal((await repository.listPending()).length, 1);

    const next = { ...initial, status: "running" as const, version: 2, updatedAt: new Date().toISOString() };
    assert.equal(await repository.replace(next, 1), true);
    assert.equal(await repository.replace({ ...next, version: 3 }, 1), false);
    assert.equal((await repository.get("owner-a", "run-a"))?.status, "running");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
