import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { BrainRunSnapshot } from "./run-state.js";
import { sofiaStateDirectory } from "../platform/state-directory.js";

export interface RunStore {
  save(snapshot: BrainRunSnapshot): Promise<void>;
  load(runId: string): Promise<BrainRunSnapshot | undefined>;
  delete(runId: string): Promise<void>;
}

// Serialize every operation for a snapshot target across store instances. This prevents
// reads from observing an older snapshot while a save is pending and delete/save races.
const operationQueues = new Map<string, Promise<void>>();

function key(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function serializeTarget<T>(target: string, action: () => Promise<T>): Promise<T> {
  const previous = operationQueues.get(target) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(action);
  const queueEntry = operation.then(() => undefined, () => undefined);
  operationQueues.set(target, queueEntry);
  void queueEntry.finally(() => {
    if (operationQueues.get(target) === queueEntry) operationQueues.delete(target);
  });
  return operation;
}

export class FileRunStore implements RunStore {
  private readonly directory: string;

  constructor(namespace: string, root = sofiaStateDirectory("runs")) {
    this.directory = path.join(root, key(namespace));
  }

  private file(runId: string): string {
    return path.join(this.directory, key(runId) + ".json");
  }

  async save(snapshot: BrainRunSnapshot): Promise<void> {
    const target = this.file(snapshot.runId);
    await serializeTarget(target, async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      await fs.chmod(this.directory, 0o700);
      const temporary = target + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(temporary, JSON.stringify(snapshot), { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporary, target);
      } finally {
        await fs.rm(temporary, { force: true });
      }
    });
  }

  async load(runId: string): Promise<BrainRunSnapshot | undefined> {
    return serializeTarget(this.file(runId), async () => {
      try {
        return JSON.parse(await fs.readFile(this.file(runId), "utf8")) as BrainRunSnapshot;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    });
  }

  async delete(runId: string): Promise<void> {
    await serializeTarget(this.file(runId), async () => {
      try {
        await fs.unlink(this.file(runId));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    });
  }
}
