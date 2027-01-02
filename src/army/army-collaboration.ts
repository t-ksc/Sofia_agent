import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { ArmyService } from "./army-service.js";

export interface ArmyMessage {
  id: string;
  armyId: string;
  senderAgentId: string;
  recipientAgentId?: string;
  body: string;
  status: "pending" | "acknowledged";
  /** Agent IDs that acknowledged this message; broadcast acknowledgements are tracked per recipient. */
  acknowledgedByAgentIds?: string[];
  createdAt: string;
  acknowledgedAt?: string;
}
export interface ArmyMemoryEntry {
  key: string;
  value: string;
  authorAgentId: string;
  updatedAt: string;
}
interface Store { messages: ArmyMessage[]; memory: ArmyMemoryEntry[]; version: number }
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const empty = (): Store => ({ messages: [], memory: [], version: 1 });
function validStore(value: unknown): value is Store {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const s = value as Partial<Store>;
  return Number.isSafeInteger(s.version) && (s.version ?? 0) > 0 &&
    Array.isArray(s.messages) && s.messages.length <= 20_000 &&
    s.messages.every(m => !!m && typeof m.id === "string" && typeof m.armyId === "string" &&
      typeof m.senderAgentId === "string" && (m.recipientAgentId === undefined || typeof m.recipientAgentId === "string") &&
      typeof m.body === "string" && (m.status === "pending" || m.status === "acknowledged") &&
      (m.acknowledgedByAgentIds === undefined || (Array.isArray(m.acknowledgedByAgentIds) && m.acknowledgedByAgentIds.length <= 10_000 && m.acknowledgedByAgentIds.every(id => typeof id === "string"))) &&
      typeof m.createdAt === "string" && (m.acknowledgedAt === undefined || typeof m.acknowledgedAt === "string")) &&
    Array.isArray(s.memory) && s.memory.length <= 1_000 &&
    s.memory.every(m => !!m && typeof m.key === "string" && typeof m.value === "string" &&
      typeof m.authorAgentId === "string" && typeof m.updatedAt === "string");
}
export class FileArmyCollaborationRepository {
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly root: string) {
    if (!path.isAbsolute(root)) throw new Error("Army collaboration store path must be absolute.");
  }
  private file(ownerId: string, armyId: string): string {
    if (!ownerId.trim() || !armyId.trim()) throw new Error("Owner and Army IDs are required.");
    return path.join(this.root, digest(ownerId), digest(armyId) + ".json");
  }
  private async read(ownerId: string, armyId: string): Promise<Store> {
    try {
      const raw = await readFile(this.file(ownerId, armyId), "utf8");
      if (Buffer.byteLength(raw) > 8_000_000) throw new Error("Army collaboration record exceeds storage limit.");
      const value: unknown = JSON.parse(raw);
      if (!validStore(value)) throw new Error("Army collaboration record is invalid.");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty();
      throw error;
    }
  }
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn);
    this.chain = result.then(() => undefined, () => undefined);
    return result;
  }
  async get(ownerId: string, armyId: string): Promise<Store> { return this.read(ownerId, armyId); }
  async update(ownerId: string, armyId: string, mutate: (store: Store) => Store): Promise<Store> {
    return this.serialize(async () => {
      const current = await this.read(ownerId, armyId);
      const next = mutate(structuredClone(current));
      next.version = current.version + 1;
      if (!validStore(next)) throw new Error("Invalid Army collaboration update.");
      const target = this.file(ownerId, armyId);
      const dir = path.dirname(target);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmp = path.join(dir, "." + randomUUID() + ".tmp");
      try {
        const handle = await open(tmp, "wx", 0o600);
        try { await handle.writeFile(JSON.stringify(next), "utf8"); await handle.sync(); }
        finally { await handle.close(); }
        await rename(tmp, target);
      } finally { await rm(tmp, { force: true }); }
      return next;
    });
  }
}
/** Owner- and Army-isolated message bus/shared memory. Agent IDs are validated against the live Army definition. */
export class ArmyCollaborationService {
  constructor(private readonly armies: ArmyService, private readonly repository: FileArmyCollaborationRepository) {}
  private async memberIds(ownerId: string, armyId: string): Promise<Set<string>> {
    const army = await this.armies.get(ownerId, armyId);
    if (!army) throw new Error("Army not found.");
    return new Set(army.agents.map(agent => agent.id));
  }
  async listMessages(ownerId: string, armyId: string, agentId?: string): Promise<ArmyMessage[]> {
    const members = await this.memberIds(ownerId, armyId);
    if (agentId && !members.has(agentId)) throw new Error("Agent is not a member of this Army.");
    const store = await this.repository.get(ownerId, armyId);
    return store.messages.filter(m => !agentId || m.senderAgentId === agentId || m.recipientAgentId === undefined || m.recipientAgentId === agentId);
  }
  async sendMessage(ownerId: string, armyId: string, senderAgentId: string, recipientAgentId: string | undefined, body: string): Promise<ArmyMessage> {
    const members = await this.memberIds(ownerId, armyId);
    if (!members.has(senderAgentId) || (recipientAgentId !== undefined && !members.has(recipientAgentId))) throw new Error("Sender or recipient is not a member of this Army.");
    if (typeof body !== "string" || !body.trim() || body.length > 8_000) throw new Error("Message body must contain 1 to 8000 characters.");
    const message: ArmyMessage = { id: randomUUID(), armyId, senderAgentId, ...(recipientAgentId ? { recipientAgentId } : {}), body: body.trim(), status: "pending", createdAt: new Date().toISOString() };
    await this.repository.update(ownerId, armyId, store => {
      if (store.messages.length >= 20_000) throw new Error("Army message history is full.");
      store.messages.push(message); return store;
    });
    return message;
  }
  async acknowledge(ownerId: string, armyId: string, messageId: string, agentId: string): Promise<ArmyMessage | undefined> {
    const members = await this.memberIds(ownerId, armyId);
    if (!members.has(agentId)) throw new Error("Agent is not a member of this Army.");
    let result: ArmyMessage | undefined;
    await this.repository.update(ownerId, armyId, store => {
      const message = store.messages.find(m => m.id === messageId);
      if (!message || message.senderAgentId === agentId ||
          (message.recipientAgentId !== undefined && message.recipientAgentId !== agentId)) return store;
      const acknowledgedByAgentIds = [...new Set([...(message.acknowledgedByAgentIds ?? []), agentId])];
      const expectedRecipients = message.recipientAgentId
        ? 1
        : Math.max(0, members.size - (members.has(message.senderAgentId) ? 1 : 0));
      const status = acknowledgedByAgentIds.length >= expectedRecipients ? "acknowledged" : "pending";
      result = {
        ...message,
        acknowledgedByAgentIds,
        status,
        ...(status === "acknowledged" ? { acknowledgedAt: message.acknowledgedAt ?? new Date().toISOString() } : {}),
      };
      store.messages = store.messages.map(m => m.id === messageId ? result! : m);
      return store;
    });
    return result;
  }
  async getMemory(ownerId: string, armyId: string): Promise<ArmyMemoryEntry[]> {
    await this.memberIds(ownerId, armyId);
    return (await this.repository.get(ownerId, armyId)).memory;
  }
  async putMemory(ownerId: string, armyId: string, key: string, value: string, authorAgentId: string): Promise<ArmyMemoryEntry> {
    const members = await this.memberIds(ownerId, armyId);
    if (!members.has(authorAgentId)) throw new Error("Memory author is not a member of this Army.");
    if (typeof key !== "string" || !key.trim() || key.length > 200 || typeof value !== "string" || value.length > 8_000) throw new Error("Memory key/value is outside the allowed size.");
    const entry = { key: key.trim(), value: value.trim(), authorAgentId, updatedAt: new Date().toISOString() };
    await this.repository.update(ownerId, armyId, store => {
      const index = store.memory.findIndex(item => item.key === entry.key);
      if (index < 0 && store.memory.length >= 1_000) throw new Error("Army shared memory is full.");
      if (index < 0) store.memory.push(entry); else store.memory[index] = entry;
      return store;
    });
    return entry;
  }
}
