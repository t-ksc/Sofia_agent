import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ArmyService } from "./army-service.js";
import { FileArmyRepository } from "./file-army-repository.js";

const input = () => ({
  id: "army-1",
  name: "Research Army",
  commanderAgentId: "commander",
  agents: [
    { id: "commander", role: "commander", name: "Commander", objective: "Coordinate work", capabilityLabels: ["planning"] },
    { id: "worker", role: "researcher", name: "Worker", objective: "Research task", capabilityLabels: ["research"] },
  ],
});

async function withRepository(run: (service: ArmyService) => Promise<void>) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sofia-army-test-"));
  try { await run(new ArmyService(new FileArmyRepository(directory))); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

test("filesystem repository persists records across repository instances", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sofia-army-restart-"));
  try {
    await new ArmyService(new FileArmyRepository(directory)).create("owner-a", input());
    const restored = new ArmyService(new FileArmyRepository(directory));
    assert.equal((await restored.get("owner-a", "army-1"))?.name, "Research Army");
    assert.equal(await restored.get("owner-b", "army-1"), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("filesystem repository enforces owner isolation and version compare-and-swap", async () => {
  await withRepository(async (service) => {
    await service.create("owner-a", input());
    await assert.rejects(() => service.create("owner-a", input()));
    assert.equal((await service.list("owner-b")).length, 0);
    const changed = await service.update("owner-a", "army-1", { expectedVersion: 1, name: "Updated" });
    assert.equal(changed.version, 2);
    await assert.rejects(() => service.update("owner-a", "army-1", { expectedVersion: 1, name: "Stale" }));
  });
});

test("filesystem repository archives only the matching owner's expected version", async () => {
  await withRepository(async (service) => {
    await service.create("owner-a", input());
    await assert.rejects(() => service.archive("owner-b", "army-1", 1));
    await service.archive("owner-a", "army-1", 1);
    assert.equal(await service.get("owner-a", "army-1"), undefined);
    assert.equal((await service.list("owner-a")).length, 0);
    await assert.rejects(() => service.create("owner-a", input()));
  });
});
