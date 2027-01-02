import { createHash, randomUUID } from "node:crypto";
import { chmod, link, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { ArmyDefinition, ArmyId, ArmyRepository } from "./types.js";

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128 && value.trim() === value;
}
const MAX_RECORD_BYTES = 20_000_000;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validDefinition(value: unknown, expectedId?: string): value is ArmyDefinition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const army = value as Partial<ArmyDefinition>;
  if (!validId(army.id) || (expectedId && army.id !== expectedId)) return false;
  if (typeof army.name !== "string" || typeof army.description !== "string") return false;
  if (typeof army.commanderAgentId !== "string" || !Array.isArray(army.agents) || !Array.isArray(army.childArmyIds)) return false;
  if (army.schemaVersion !== 1 || !Number.isSafeInteger(army.version) || (army.version ?? 0) < 1) return false;
  if (typeof army.createdAt !== "string" || !Number.isFinite(Date.parse(army.createdAt))) return false;
  if (typeof army.updatedAt !== "string" || !Number.isFinite(Date.parse(army.updatedAt))) return false;
  if (army.archivedAt !== undefined && (typeof army.archivedAt !== "string" || !Number.isFinite(Date.parse(army.archivedAt)))) return false;
  if (army.agents.length > 10_000 || army.childArmyIds.length > 10_000) return false;
  return army.agents.every((agent) => !!agent && typeof agent === "object" &&
    validId(agent.id) &&
    typeof agent.name === "string" && typeof agent.role === "string" &&
    typeof agent.objective === "string" && Array.isArray(agent.capabilityLabels) &&
    agent.capabilityLabels.every((label) => typeof label === "string") &&
    (agent.dependsOnAgentIds === undefined || (Array.isArray(agent.dependsOnAgentIds) &&
      agent.dependsOnAgentIds.every((id) => validId(id)))) &&
    (agent.modelRouteId === undefined || typeof agent.modelRouteId === "string")) &&
    army.childArmyIds.every((id) => validId(id));
}

/**
 * Single-process filesystem repository. Writes are atomic and owner/army IDs are
 * hashed before becoming path segments. For multiple API replicas, replace this
 * adapter with a transactional database implementation; do not share this store
 * across replicas and assume cross-process compare-and-swap.
 */
export class FileArmyRepository implements ArmyRepository {
  private readonly root: string;
  private chain: Promise<void> = Promise.resolve();

  constructor(root: string) {
    if (!path.isAbsolute(root)) throw new Error("Army repository path must be absolute.");
    this.root = root;
  }

  private ownerDirectory(ownerId: string): string {
    if (!ownerId.trim()) throw new Error("Army owner ID is required.");
    return path.join(this.root, digest(ownerId));
  }

  private file(ownerId: string, armyId: ArmyId): string {
    if (!validId(armyId)) throw new Error("Unsafe army ID.");
    return path.join(this.ownerDirectory(ownerId), digest(armyId) + ".json");
  }

  private async ensureDirectory(ownerId: string): Promise<string> {
    const directory = this.ownerDirectory(ownerId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try { await chmod(directory, 0o700); } catch { /* platform may not support chmod */ }
    return directory;
  }

  private async readFile(ownerId: string, armyId: ArmyId): Promise<ArmyDefinition | undefined> {
    try {
      const raw = await readFile(this.file(ownerId, armyId), "utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) throw new Error("Army record exceeds storage limit.");
      const parsed: unknown = JSON.parse(raw);
      if (!validDefinition(parsed, armyId)) throw new Error("Army record is invalid.");
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.chain.then(operation);
    this.chain = result.then(() => undefined, () => undefined);
    return result;
  }

  async create(ownerId: string, army: ArmyDefinition): Promise<void> {
    await this.serialize(async () => {
      if (!validDefinition(army)) throw new Error("Invalid army record.");
      const directory = await this.ensureDirectory(ownerId);
      const target = this.file(ownerId, army.id);
      const temporary = path.join(directory, "." + randomUUID() + ".tmp");
      try {
        const handle = await open(temporary, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(army), "utf8");
          await handle.sync();
        } finally {
          await handle.close();
        }
        try {
          // link() publishes the fully-written file atomically and fails if target exists.
          await link(temporary, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new Error("Army ID already exists for this owner.");
          }
          throw error;
        }
      } finally {
        await rm(temporary, { force: true });
      }
      try { await chmod(directory, 0o700); } catch { /* platform may not support chmod */ }
    });
  }

  async get(ownerId: string, armyId: ArmyId): Promise<ArmyDefinition | undefined> {
    const army = await this.readFile(ownerId, armyId);
    return army?.archivedAt ? undefined : army;
  }

  async list(ownerId: string): Promise<ArmyDefinition[]> {
    const directory = this.ownerDirectory(ownerId);
    let names: string[];
    try { names = await readdir(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const armies: ArmyDefinition[] = [];
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const raw = await readFile(path.join(directory, name), "utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { continue; }
      if (validDefinition(parsed) && !parsed.archivedAt && digest(parsed.id) + ".json" === name) armies.push(parsed);
    }
    return armies.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async replace(ownerId: string, army: ArmyDefinition, expectedVersion: number): Promise<boolean> {
    return this.serialize(async () => {
      if (!validDefinition(army)) throw new Error("Invalid army record.");
      const current = await this.readFile(ownerId, army.id);
      if (!current || current.version !== expectedVersion || army.version !== expectedVersion + 1) return false;
      const target = this.file(ownerId, army.id);
      const temporary = target + "." + randomUUID() + ".tmp";
      try {
        const handle = await open(temporary, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify(army), "utf8"); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
      return true;
    });
  }

  async archive(ownerId: string, armyId: ArmyId, expectedVersion: number): Promise<boolean> {
    return this.serialize(async () => {
      const current = await this.readFile(ownerId, armyId);
      if (!current || current.archivedAt || current.version !== expectedVersion) return false;
      const archived: ArmyDefinition = {
        ...current,
        version: current.version + 1,
        updatedAt: new Date().toISOString(),
        archivedAt: new Date().toISOString(),
      };
      const target = this.file(ownerId, armyId);
      const temporary = target + "." + randomUUID() + ".tmp";
      try {
        const handle = await open(temporary, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify(archived), "utf8"); await handle.sync(); }
        finally { await handle.close(); }
        await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
      return true;
    });
  }
}
