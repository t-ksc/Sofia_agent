import { createHash, randomUUID } from "node:crypto";
import { chmod, link, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { ArmyRunRecord, ArmyRunRepository } from "./army-run-types.js";
import { redactSecrets } from "../security/guard.js";

const MAX_RECORD_BYTES = 20_000_000;
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

function validRecord(value: unknown, ownerId?: string, runId?: string): value is ArmyRunRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<ArmyRunRecord>;
  return typeof item.id === "string" && item.id.length > 0 &&
    (!runId || item.id === runId) &&
    typeof item.ownerId === "string" && item.ownerId.length > 0 &&
    (!ownerId || item.ownerId === ownerId) &&
    typeof item.armyId === "string" && !!item.armySnapshot && typeof item.armySnapshot === "object" &&
    item.armySnapshot.id === item.armyId && Array.isArray(item.armySnapshot.agents) && typeof item.task === "string" &&
    (item.executionPlan === undefined || (Array.isArray(item.executionPlan) && item.executionPlan.length <= 1_000 &&
      item.executionPlan.every((member) => !!member && typeof member.armyId === "string" &&
        typeof member.armyName === "string" && typeof member.agentId === "string" &&
        typeof member.agentName === "string" && typeof member.role === "string" &&
        typeof member.objective === "string" && Array.isArray(member.capabilityLabels) &&
        Array.isArray(member.dependsOnAgentIds) && typeof member.isCommander === "boolean"))) &&
    ["queued", "running", "completed", "failed", "cancelled"].includes(item.status ?? "") &&
    Number.isSafeInteger(item.currentAgentIndex) && (item.currentAgentIndex ?? -1) >= 0 &&
    (item.completedMemberIndexes === undefined || (Array.isArray(item.completedMemberIndexes) &&
      item.completedMemberIndexes.length <= 1_000 &&
      item.completedMemberIndexes.every((index) => Number.isSafeInteger(index) && index >= 0 && index < 1_000))) &&
    (item.activeJobs === undefined || (!!item.activeJobs && typeof item.activeJobs === "object" &&
      !Array.isArray(item.activeJobs) && Object.entries(item.activeJobs).length <= 4 &&
      Object.entries(item.activeJobs).every(([index, jobId]) =>
        /^(0|[1-9][0-9]*)$/.test(index) && Number(index) < 1_000 &&
        typeof jobId === "string" && jobId.length > 0 && jobId.length <= 256))) &&
    Array.isArray(item.reports) && item.reports.every((report) =>
      !!report && typeof report.armyId === "string" && typeof report.agentId === "string" && typeof report.agentName === "string" &&
      typeof report.jobId === "string" && typeof report.summary === "string" &&
      typeof report.completedAt === "string") &&
    Number.isSafeInteger(item.version) && (item.version ?? 0) > 0 &&
    typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt)) &&
    typeof item.updatedAt === "string" && Number.isFinite(Date.parse(item.updatedAt));
}

/**
 * Atomic, owner-scoped file persistence for the Army coordinator.
 * Like FileArmyRepository, this adapter is single-process/single-host; use a
 * transactional shared database before running multiple API replicas.
 */
export class FileArmyRunRepository implements ArmyRunRepository {
  private readonly root: string;
  private chain: Promise<void> = Promise.resolve();

  constructor(root: string) {
    if (!path.isAbsolute(root)) throw new Error("Army run repository path must be absolute.");
    this.root = root;
  }

  private ownerDirectory(ownerId: string): string {
    if (!ownerId.trim()) throw new Error("Army run owner ID is required.");
    return path.join(this.root, digest(ownerId));
  }

  private file(ownerId: string, runId: string): string {
    if (!runId || runId.length > 128 || runId.trim() !== runId) throw new Error("Unsafe army run ID.");
    return path.join(this.ownerDirectory(ownerId), digest(runId) + ".json");
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.chain.then(operation);
    this.chain = result.then(() => undefined, () => undefined);
    return result;
  }

  private async read(ownerId: string, runId: string): Promise<ArmyRunRecord | undefined> {
    try {
      const raw = await readFile(this.file(ownerId, runId), "utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) throw new Error("Army run record exceeds storage limit.");
      const parsed: unknown = JSON.parse(raw);
      if (!validRecord(parsed, ownerId, runId)) throw new Error("Army run record is invalid.");
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private async write(record: ArmyRunRecord, createOnly: boolean): Promise<void> {
    if (!validRecord(record)) throw new Error("Invalid army run record.");
    const directory = this.ownerDirectory(record.ownerId);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    try { await chmod(directory, 0o700); } catch { /* platform may not support chmod */ }
    const target = this.file(record.ownerId, record.id);
    const temporary = path.join(directory, "." + randomUUID() + ".tmp");
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify(redactSecrets(record)), "utf8"); await handle.sync(); }
      finally { await handle.close(); }
      if (createOnly) await link(temporary, target);
      else await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  async create(record: ArmyRunRecord): Promise<void> {
    await this.serialize(async () => {
      try { await this.write(record, true); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Army run ID already exists.");
        throw error;
      }
    });
  }

  async get(ownerId: string, runId: string): Promise<ArmyRunRecord | undefined> {
    return this.read(ownerId, runId);
  }

  async list(ownerId: string): Promise<ArmyRunRecord[]> {
    const directory = this.ownerDirectory(ownerId);
    let names: string[];
    try { names = await readdir(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const records: ArmyRunRecord[] = [];
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const raw = await readFile(path.join(directory, name), "utf8");
      if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(raw); } catch { continue; }
      if (validRecord(parsed, ownerId) && digest(parsed.id) + ".json" === name) records.push(parsed);
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listPending(): Promise<ArmyRunRecord[]> {
    let owners: string[];
    try { owners = await readdir(this.root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const pending: ArmyRunRecord[] = [];
    for (const ownerDirectory of owners) {
      if (!/^[a-f0-9]{64}$/.test(ownerDirectory)) continue;
      let names: string[];
      try { names = await readdir(path.join(this.root, ownerDirectory)); } catch { continue; }
      for (const name of names) {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        let parsed: unknown;
        try {
          const raw = await readFile(path.join(this.root, ownerDirectory, name), "utf8");
          if (Buffer.byteLength(raw, "utf8") > MAX_RECORD_BYTES) continue;
          parsed = JSON.parse(raw);
        } catch { continue; }
        if (validRecord(parsed) && digest(parsed.ownerId) === ownerDirectory &&
            (parsed.status === "queued" || parsed.status === "running")) pending.push(parsed);
      }
    }
    return pending;
  }

  async replace(record: ArmyRunRecord, expectedVersion: number): Promise<boolean> {
    return this.serialize(async () => {
      const current = await this.read(record.ownerId, record.id);
      if (!current || current.version !== expectedVersion || record.version !== expectedVersion + 1) return false;
      await this.write(record, false);
      return true;
    });
  }
}
