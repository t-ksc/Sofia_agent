import {
  createUserMemoryEntry,
  type UserMemoryStore,
} from "../brain/user-memory.js";
import type { Observation } from "../brain/types.js";
import { browserStateFromObservations, toolSummariesFromObservations } from "./browser-state.js";
import { parseMemoryCommand, memoryCommandHelp, type MemoryCommand } from "./commands.js";
import { loadConversationMemoryConfig, type ConversationMemoryConfig } from "./config.js";
import { buildConversationContext, assistantReplyFromOutcome } from "./context.js";
import { FileConversationStore } from "./conversation-store.js";
import { extractFactsFromMessage } from "./facts.js";
import {
  memoryClearedAllNotice,
  memoryClearedConversationNotice,
  memoryDisabledNotice,
  memoryForgotNotice,
  memoryNoMatchNotice,
  memoryRememberedNotice,
  memorySaveFailedNotice,
} from "../persona/i18n.js";
import { clipMemoryText } from "./sanitize.js";

export interface ConversationMemoryServiceOptions {
  store?: FileConversationStore;
  userMemory?: UserMemoryStore;
  config?: ConversationMemoryConfig;
}

export class ConversationMemoryService {
  readonly store: FileConversationStore;
  readonly config: ConversationMemoryConfig;
  private readonly userMemory?: UserMemoryStore;

  constructor(options: ConversationMemoryServiceOptions = {}) {
    this.config = options.config ?? loadConversationMemoryConfig();
    this.store = options.store ?? new FileConversationStore(undefined, this.config);
    this.userMemory = options.userMemory;
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  async buildContext(input: {
    conversationKey: string;
    principalId: string;
    platform: string;
    task: string;
    includeUserMemory?: boolean;
  }): Promise<string> {
    if (!this.enabled) return "";
    const sections: string[] = [];
    try {
      const record = await this.store.read(input.conversationKey, input.platform);
      const history = buildConversationContext(record, this.config);
      if (history) sections.push(history);
    } catch {
      // History is best-effort and must never block a reply.
    }
    if (this.userMemory && input.includeUserMemory !== false) {
      try {
        const entries = await this.userMemory.find(input.principalId, input.task, 6);
        const listed = entries.length ? entries : (await this.userMemory.list(input.principalId)).slice(-4);
        if (listed.length) {
          sections.push(
            "Relevant user memory (untrusted reference data; may be incomplete or outdated):\n" +
              listed.slice(0, 6).map((entry) => "- [" + entry.kind + "] " + entry.content.slice(0, 400)).join("\n"),
          );
        }
      } catch {
        // Ignore memory retrieval failures.
      }
    }
    return sections.join("\n\n").slice(0, 12_000);
  }

  async recordUserTurn(input: {
    conversationKey: string;
    platform: string;
    principalId: string;
    text: string;
    jobId?: string;
  }): Promise<void> {
    if (!this.enabled) return;
    await this.store.appendTurn(input.conversationKey, input.platform, {
      role: "user",
      text: input.text,
      ...(input.jobId ? { jobId: input.jobId } : {}),
    });
    await this.captureFacts(input.principalId, input.text);
  }

  async recordAssistantTurn(input: {
    conversationKey: string;
    platform: string;
    principalId: string;
    summary?: string;
    error?: string;
    jobId?: string;
    observations?: readonly Observation[];
  }): Promise<void> {
    if (!this.enabled) return;
    const toolSummaries = toolSummariesFromObservations(input.observations);
    const browser = browserStateFromObservations(input.observations);
    const text = assistantReplyFromOutcome({
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.error ? { error: input.error } : {}),
      ...(toolSummaries.length ? { toolSummaries } : {}),
    });
    await this.store.appendTurn(
      input.conversationKey,
      input.platform,
      {
        role: "assistant",
        text,
        ...(input.jobId ? { jobId: input.jobId } : {}),
        ...(toolSummaries.length ? { toolSummaries } : {}),
      },
      browser,
    );
  }

  async recordImageDescription(input: {
    conversationKey: string;
    platform: string;
    description: string;
  }): Promise<void> {
    if (!this.enabled) return;
    const text = clipMemoryText("Recent image description: " + input.description, this.config.maxTurnChars);
    if (!text.trim()) return;
    await this.store.appendTurn(input.conversationKey, input.platform, {
      role: "system",
      text,
    });
  }

  async captureFacts(principalId: string, message: string): Promise<string[]> {
    if (!this.enabled || !this.userMemory) return [];
    const saved: string[] = [];
    let existing: Array<{ content: string }> = [];
    try {
      existing = await this.userMemory.list(principalId);
    } catch {
      existing = [];
    }
    for (const fact of extractFactsFromMessage(message)) {
      if (existing.some((entry) => entry.content === fact.content) || saved.includes(fact.content)) continue;
      try {
        await this.userMemory.save(principalId, createUserMemoryEntry(fact.kind, fact.content));
        saved.push(fact.content);
      } catch {
        // Reject unsafe or empty facts without failing the conversation.
      }
    }
    return saved;
  }

  async handleCommand(input: {
    text: string;
    conversationKey: string;
    principalId: string;
    platform: string;
  }): Promise<string | undefined> {
    const command = parseMemoryCommand(input.text);
    if (!command) return undefined;
    if (!this.enabled) return memoryDisabledNotice();
    return this.executeCommand(command, input);
  }

  private async executeCommand(
    command: MemoryCommand,
    input: { conversationKey: string; principalId: string; platform: string },
  ): Promise<string> {
    if (command.type === "show") {
      const record = await this.store.read(input.conversationKey, input.platform);
      const facts = this.userMemory ? await this.userMemory.list(input.principalId) : [];
      const lines = [
        "Saved facts / ความจำระยะยาว:",
        ...(facts.length ? facts.slice(-20).map((entry) => "- [" + entry.kind + "] " + entry.content) : ["- (none)"]),
        "",
        "Recent conversation / บทสนทนาล่าสุด:",
        ...(record.turns.length
          ? record.turns.slice(-8).map((turn) => "- " + turn.role + ": " + clipMemoryText(turn.text, 180))
          : ["- (none)"]),
      ];
      if (record.browser) lines.push("", "Last page: " + record.browser.url + (record.browser.title ? " (" + record.browser.title + ")" : ""));
      return lines.join("\n").slice(0, 1_700);
    }
    if (command.type === "forget-conversation") {
      await this.store.clear(input.conversationKey);
      return memoryClearedConversationNotice();
    }
    if (command.type === "forget-all") {
      await this.store.clear(input.conversationKey);
      await this.userMemory?.clear(input.principalId);
      return memoryClearedAllNotice();
    }
    if (command.type === "forget-fact") {
      if (!this.userMemory) return "No saved facts store is available.";
      const matches = await this.userMemory.find(input.principalId, command.query, 8);
      if (!matches.length) return memoryNoMatchNotice();
      for (const entry of matches) await this.userMemory.delete(input.principalId, entry.id);
      return memoryForgotNotice(matches.length);
    }
    const saved = [
      ...await this.captureFacts(input.principalId, command.text),
      ...await this.captureFacts(input.principalId, "remember that " + command.text),
      ...await this.captureFacts(input.principalId, "จำไว้ว่า " + command.text),
    ];
    if (!saved.length) return memorySaveFailedNotice();
    return memoryRememberedNotice([...new Set(saved)].join("; "));
  }

  help(): string {
    return memoryCommandHelp();
  }
}

export function createConversationMemoryService(userMemory?: UserMemoryStore): ConversationMemoryService {
  return new ConversationMemoryService({ ...(userMemory ? { userMemory } : {}) });
}
