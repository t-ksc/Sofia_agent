import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { sofiaStateDirectory } from "../platform/state-directory.js";

export type AssistantItemStatus = "enabled" | "paused" | "disabled";
export type AssistantPlatform = "discord" | "telegram" | "api";

export interface AssistantDestination {
  platform: AssistantPlatform;
  channelId: string;
  ownerKeyId: string;
  sessionKey?: string;
}

export interface AssistantSchedule {
  id: string;
  name: string;
  task: string;
  kind: "cron" | "once";
  cron?: string;
  runAt?: string;
  timeZone: string;
  status: AssistantItemStatus;
  destination: AssistantDestination;
  catchUpWindowMs: number;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastJobId?: string;
  lastDeliveryAt?: string;
}

export interface AssistantMonitor {
  id: string;
  name: string;
  kind: "threshold" | "change" | "condition";
  task: string;
  subject: string;
  condition: string;
  threshold?: number;
  comparator?: "lt" | "lte" | "gt" | "gte";
  intervalCron: string;
  timeZone: string;
  status: AssistantItemStatus;
  destination: AssistantDestination;
  createdAt: string;
  updatedAt: string;
  nextRunAt: string;
  lastRunAt?: string;
  lastJobId?: string;
  lastHash?: string;
  lastConditionMet?: boolean;
  lastNotifiedHash?: string;
  lastObservation?: string;
}

export interface AssistantExecution {
  id: string;
  itemId: string;
  itemType: "schedule" | "monitor";
  scheduledFor: string;
  startedAt: string;
  finishedAt?: string;
  status: "claimed" | "running" | "completed" | "failed" | "skipped" | "cancelled";
  jobId?: string;
  error?: string;
  notified?: boolean;
}

export interface AssistantState {
  schedules: AssistantSchedule[];
  monitors: AssistantMonitor[];
  history: AssistantExecution[];
}

export interface AssistantStore {
  transact<T>(operation: (state: AssistantState) => Promise<T> | T): Promise<T>;
}

function emptyState(): AssistantState {
  return { schedules: [], monitors: [], history: [] };
}

export class MemoryAssistantStore implements AssistantStore {
  constructor(private readonly state: AssistantState = emptyState()) {}
  async transact<T>(operation: (state: AssistantState) => Promise<T> | T): Promise<T> {
    return operation(this.state);
  }
}

export class FileAssistantStore implements AssistantStore {
  private readonly file: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(root = sofiaStateDirectory("schedules")) {
    this.file = path.join(root, "assistant.json");
  }

  private async read(): Promise<AssistantState> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as Partial<AssistantState>;
      return {
        schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [],
        monitors: Array.isArray(parsed.monitors) ? parsed.monitors : [],
        history: Array.isArray(parsed.history) ? parsed.history : [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
  }

  async transact<T>(operation: (state: AssistantState) => Promise<T> | T): Promise<T> {
    const run = this.chain.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const state = await this.read();
      const result = await operation(state);
      if (state.history.length > 5_000) state.history.splice(0, state.history.length - 5_000);
      const temporary = this.file + "." + randomUUID() + ".tmp";
      try {
        await fs.writeFile(temporary, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporary, this.file);
      } finally {
        await fs.rm(temporary, { force: true });
      }
      return result;
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
}
