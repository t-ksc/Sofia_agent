import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { sofiaStateDirectory } from "../platform/state-directory.js";
import { loadConversationMemoryConfig, type ConversationMemoryConfig } from "./config.js";
import { clipMemoryText, looksLikePromptInjection } from "./sanitize.js";
import type { ConversationBrowserState } from "./browser-state.js";

export type ConversationTurnRole = "user" | "assistant" | "tool" | "system";

export interface ConversationTurn {
  id: string;
  role: ConversationTurnRole;
  text: string;
  createdAt: string;
  jobId?: string;
  toolSummaries?: string[];
}

export interface ConversationRecord {
  version: 1;
  keyHash: string;
  platform: string;
  updatedAt: string;
  summary: string;
  turns: ConversationTurn[];
  browser?: ConversationBrowserState;
}

const WRITES = new Map<string, Promise<void>>();

function hashKey(conversationKey: string): string {
  if (!conversationKey.trim() || conversationKey.length > 2_048) {
    throw new Error("Invalid conversation memory key.");
  }
  return createHash("sha256").update(conversationKey).digest("hex");
}

function validTurn(value: unknown): value is ConversationTurn {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const turn = value as Partial<ConversationTurn>;
  return typeof turn.id === "string" &&
    (turn.role === "user" || turn.role === "assistant" || turn.role === "tool" || turn.role === "system") &&
    typeof turn.text === "string" &&
    typeof turn.createdAt === "string";
}

function validRecord(value: unknown): value is ConversationRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Partial<ConversationRecord>;
  return record.version === 1 &&
    typeof record.keyHash === "string" &&
    typeof record.platform === "string" &&
    typeof record.updatedAt === "string" &&
    typeof record.summary === "string" &&
    Array.isArray(record.turns);
}

export class FileConversationStore {
  constructor(
    private readonly root = sofiaStateDirectory("conversations"),
    private readonly config: ConversationMemoryConfig = loadConversationMemoryConfig(),
  ) {}

  private fileFor(conversationKey: string): string {
    return path.join(this.root, hashKey(conversationKey) + ".json");
  }

  private async withLock<T>(conversationKey: string, operation: () => Promise<T>): Promise<T> {
    const key = path.resolve(this.root) + ":" + hashKey(conversationKey);
    const previous = WRITES.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    WRITES.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (WRITES.get(key) === tail) WRITES.delete(key);
    }
  }

  private empty(conversationKey: string, platform: string): ConversationRecord {
    return {
      version: 1,
      keyHash: hashKey(conversationKey),
      platform,
      updatedAt: new Date().toISOString(),
      summary: "",
      turns: [],
    };
  }

  async read(conversationKey: string, platform = "unknown"): Promise<ConversationRecord> {
    try {
      const raw: unknown = JSON.parse(await fs.readFile(this.fileFor(conversationKey), "utf8"));
      if (!validRecord(raw) || raw.keyHash !== hashKey(conversationKey)) return this.empty(conversationKey, platform);
      return {
        ...raw,
        summary: clipMemoryText(raw.summary, 2_000),
        turns: raw.turns.filter(validTurn).slice(-this.config.maxStoredTurns).map((turn) => ({
          ...turn,
          text: clipMemoryText(turn.text, this.config.maxTurnChars),
          ...(turn.toolSummaries ? { toolSummaries: turn.toolSummaries.map((item) => clipMemoryText(item, 240)).slice(0, 8) } : {}),
        })),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return this.empty(conversationKey, platform);
      return this.empty(conversationKey, platform);
    }
  }

  async appendTurn(
    conversationKey: string,
    platform: string,
    turn: Omit<ConversationTurn, "id" | "createdAt"> & { id?: string; createdAt?: string },
    browser?: ConversationBrowserState,
  ): Promise<ConversationRecord> {
    return this.withLock(conversationKey, async () => {
      const record = await this.read(conversationKey, platform);
      const text = clipMemoryText(turn.text, this.config.maxTurnChars);
      if (!text) return record;
      record.turns.push({
        id: turn.id ?? randomUUID(),
        role: turn.role,
        text,
        createdAt: turn.createdAt ?? new Date().toISOString(),
        ...(turn.jobId ? { jobId: turn.jobId.slice(0, 80) } : {}),
        ...(turn.toolSummaries?.length
          ? { toolSummaries: turn.toolSummaries.map((item) => clipMemoryText(item, 240)).filter(Boolean).slice(0, 8) }
          : {}),
      });
      if (browser?.url) record.browser = browser;
      this.compact(record);
      record.updatedAt = new Date().toISOString();
      record.platform = platform;
      await this.write(conversationKey, record);
      return record;
    });
  }

  async clear(conversationKey: string): Promise<void> {
    await this.withLock(conversationKey, async () => {
      await fs.rm(this.fileFor(conversationKey), { force: true });
    });
  }

  private compact(record: ConversationRecord): void {
    if (record.turns.length <= this.config.maxStoredTurns) return;
    const overflow = record.turns.splice(0, record.turns.length - this.config.maxStoredTurns);
    const extra = overflow
      .filter((turn) => !looksLikePromptInjection(turn.text))
      .map((turn) => turn.role + ": " + clipMemoryText(turn.text, 160))
      .join(" | ");
    record.summary = clipMemoryText([record.summary, extra].filter(Boolean).join(" | "), 2_000);
  }

  private async write(conversationKey: string, record: ConversationRecord): Promise<void> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    await fs.chmod(this.root, 0o700);
    const file = this.fileFor(conversationKey);
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      await fs.writeFile(temporary, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 });
      await fs.chmod(temporary, 0o600);
      await fs.rename(temporary, file);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
}
