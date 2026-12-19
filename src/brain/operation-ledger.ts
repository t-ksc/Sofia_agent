import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { sofiaStateDirectory } from "../platform/state-directory.js";

export type OperationStatus = "intent" | "started" | "succeeded" | "failed" | "uncertain" | "reconciled";
export type OperationResolution = "confirmed_applied" | "confirmed_not_applied";

export interface OperationLedgerEvent {
  runId: string;
  operationId: string;
  stepId: string;
  tool: string;
  status: OperationStatus;
  timestamp?: string;
  resolution?: OperationResolution;
}

export interface OperationLedgerRecord extends Required<Omit<OperationLedgerEvent, "resolution">> {
  resolution?: OperationResolution;
  sequence: number;
  previousHash: string | null;
  hash: string;
}

export interface OperationLedger {
  append(event: OperationLedgerEvent): Promise<OperationLedgerRecord>;
  read(runId: string): Promise<OperationLedgerRecord[]>;
}

export interface OperationReconciliationView {
  operationId: string;
  stepId: string;
  tool: string;
  status: OperationStatus;
  requiresReconciliation: boolean;
  allowedResolutions: readonly OperationResolution[];
}

/** Returns the latest state of each operation without changing or replaying anything. */
export function inspectOperationLedger(
  records: readonly OperationLedgerRecord[],
): OperationReconciliationView[] {
  const latest = new Map<string, OperationLedgerRecord>();
  for (const record of records) latest.set(record.operationId, record);
  return [...latest.values()].map((record) => ({
    operationId: record.operationId,
    stepId: record.stepId,
    tool: record.tool,
    status: record.status,
    requiresReconciliation: record.status === "uncertain",
    allowedResolutions: record.status === "uncertain"
      ? ["confirmed_applied", "confirmed_not_applied"] as const
      : [],
  }));
}

const queues = new Map<string, Promise<void>>();
const GENESIS: string | null = null;

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function safeId(value: string, label: string): string {
  if (!value.trim() || value.length > 512) throw new Error("Invalid operation ledger " + label);
  return value;
}

/**
 * Append-only, hash-chained operation journal. It intentionally records identifiers
 * and tool names only; tool inputs, outputs, credentials and user payloads are excluded.
 */
export class FileOperationLedger implements OperationLedger {
  private readonly directory: string;

  constructor(namespace: string, root = sofiaStateDirectory("operations")) {
    this.directory = path.join(root, digest(namespace));
  }

  private file(runId: string): string {
    return path.join(this.directory, digest(runId) + ".jsonl");
  }

  private async serialized<T>(file: string, operation: () => Promise<T>): Promise<T> {
    const previous = queues.get(file) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => gate);
    queues.set(file, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (queues.get(file) === tail) queues.delete(file);
    }
  }

  async append(event: OperationLedgerEvent): Promise<OperationLedgerRecord> {
    safeId(event.runId, "run id");
    safeId(event.operationId, "operation id");
    safeId(event.stepId, "step id");
    safeId(event.tool, "tool name");
    const file = this.file(event.runId);
    return this.serialized(file, async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      await fs.chmod(this.directory, 0o700);
      const existing = await this.readUnlocked(event.runId);
      const operationRecords = existing.filter((record) => record.operationId === event.operationId);
      const previousStatus = operationRecords.at(-1)?.status;
      const allowed: Record<OperationStatus, readonly OperationStatus[]> = {
        intent: ["intent"],
        started: ["intent"],
        succeeded: ["started"],
        failed: ["started"],
        uncertain: ["started"],
        reconciled: ["uncertain"],
      };
      if (!allowed[event.status].includes(previousStatus as OperationStatus)) {
        throw new Error("Invalid operation ledger transition: " + String(previousStatus) + " -> " + event.status);
      }
      if (event.status === "reconciled" && !event.resolution) {
        throw new Error("Operation reconciliation requires an explicit resolution");
      }
      if (event.status !== "reconciled" && event.resolution) {
        throw new Error("Resolution is only valid for reconciled operations");
      }
      const previousHash = existing.at(-1)?.hash ?? GENESIS;
      const core = {
        runId: event.runId,
        operationId: event.operationId,
        stepId: event.stepId,
        tool: event.tool,
        status: event.status,
        ...(event.resolution ? { resolution: event.resolution } : {}),
        timestamp: event.timestamp ?? new Date().toISOString(),
        sequence: existing.length + 1,
        previousHash,
      };
      const record: OperationLedgerRecord = { ...core, hash: digest(core) };
      const handle = await fs.open(file, "a", 0o600);
      try {
        await handle.chmod(0o600);
        await handle.writeFile(JSON.stringify(record) + "\n", "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
      return record;
    });
  }

  async read(runId: string): Promise<OperationLedgerRecord[]> {
    safeId(runId, "run id");
    return this.serialized(this.file(runId), () => this.readUnlocked(runId));
  }

  private async readUnlocked(runId: string): Promise<OperationLedgerRecord[]> {
    let source: string;
    try {
      source = await fs.readFile(this.file(runId), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    if (source.length > 0 && !source.endsWith("\n")) {
      throw new Error("Operation ledger has an incomplete trailing record");
    }
    const records: OperationLedgerRecord[] = [];
    let previousHash: string | null = GENESIS;
    const latestByOperation = new Map<string, OperationStatus>();
    for (const [index, line] of source.split("\n").filter(Boolean).entries()) {
      let parsed: OperationLedgerRecord;
      try {
        parsed = JSON.parse(line) as OperationLedgerRecord;
      } catch {
        throw new Error("Operation ledger contains invalid JSON at sequence " + (index + 1));
      }
      const { hash, ...core } = parsed;
      const previousStatus = latestByOperation.get(parsed.operationId);
      const allowed: Record<OperationStatus, readonly OperationStatus[]> = {
        intent: ["intent"],
        started: ["intent"],
        succeeded: ["started"],
        failed: ["started"],
        uncertain: ["started"],
        reconciled: ["uncertain"],
      };
      if (
        !Object.prototype.hasOwnProperty.call(allowed, parsed.status) ||
        parsed.sequence !== index + 1 ||
        parsed.runId !== runId ||
        parsed.previousHash !== previousHash ||
        digest(core) !== hash ||
        !allowed[parsed.status].includes(previousStatus as OperationStatus) ||
        (parsed.status === "reconciled" && !parsed.resolution) ||
        (parsed.status !== "reconciled" && parsed.resolution !== undefined)
      ) {
        throw new Error("Operation ledger integrity or lifecycle check failed at sequence " + (index + 1));
      }
      latestByOperation.set(parsed.operationId, parsed.status);
      records.push(parsed);
      previousHash = hash;
    }
    return records;
  }
}
