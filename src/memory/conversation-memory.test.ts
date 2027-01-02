import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileUserMemoryStore } from "../brain/user-memory.js";
import { SofiaAgent } from "../agent/core.js";
import type { ModelRoute } from "../models/types.js";
import { conversationMemoryKey } from "./conversation-key.js";
import { FileConversationStore } from "./conversation-store.js";
import { ConversationMemoryService } from "./service.js";
import { loadConversationMemoryConfig } from "./config.js";
import { buildConversationContext } from "./context.js";

const route: ModelRoute = {
  id: "test-route",
  capabilities: ["fast"],
  costWeight: 1,
  latencyWeight: 1,
  qualityWeight: 1,
  healthy: true,
};

async function withTemp<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "sofia-conversation-memory-"));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function serviceFor(root: string, userMemory?: FileUserMemoryStore): ConversationMemoryService {
  const config = { ...loadConversationMemoryConfig({}), enabled: true };
  return new ConversationMemoryService({
    store: new FileConversationStore(join(root, "conversations"), config),
    config,
    ...(userMemory ? { userMemory } : {}),
  });
}

test("multi-turn follow-up context includes the previous user question and Sofia reply", async () => {
  await withTemp(async (root) => {
    const memory = serviceFor(root);
    const key = conversationMemoryKey({
      platform: "discord",
      userId: "user-a",
      channelId: "channel-a",
      conversationId: "channel-a",
    });
    await memory.recordUserTurn({
      conversationKey: key,
      platform: "discord",
      principalId: "discord:user-a",
      text: "What's the weather in Bangkok today?",
    });
    await memory.recordAssistantTurn({
      conversationKey: key,
      platform: "discord",
      principalId: "discord:user-a",
      summary: "Bangkok is sunny and 32C today.",
      jobId: "job-1",
    });
    const context = await memory.buildContext({
      conversationKey: key,
      principalId: "discord:user-a",
      platform: "discord",
      task: "and tomorrow?",
    });
    assert.match(context, /What's the weather in Bangkok today\?/);
    assert.match(context, /Bangkok is sunny and 32C today/);
    assert.match(context, /and tomorrow|follow-ups/i);
  });
});

test("conversation history survives a process restart", async () => {
  await withTemp(async (root) => {
    const directory = join(root, "conversations");
    const key = conversationMemoryKey({
      platform: "telegram",
      userId: "42",
      channelId: "42",
    });
    const first = new FileConversationStore(directory);
    await first.appendTurn(key, "telegram", { role: "user", text: "Remember the project codename is Lotus" });
    await first.appendTurn(key, "telegram", { role: "assistant", text: "Noted, Lotus." });
    const restarted = new FileConversationStore(directory);
    const record = await restarted.read(key, "telegram");
    assert.equal(record.turns.length, 2);
    assert.match(buildConversationContext(record), /Lotus/);
  });
});

test("conversation memory stays isolated between channels and users", async () => {
  await withTemp(async (root) => {
    const memory = serviceFor(root);
    const channelA = conversationMemoryKey({ platform: "discord", userId: "user-a", channelId: "channel-a" });
    const channelB = conversationMemoryKey({ platform: "discord", userId: "user-a", channelId: "channel-b" });
    const otherUser = conversationMemoryKey({ platform: "discord", userId: "user-b", channelId: "channel-a" });
    await memory.recordUserTurn({ conversationKey: channelA, platform: "discord", principalId: "discord:user-a", text: "secret plan for channel A" });
    await memory.recordAssistantTurn({ conversationKey: channelA, platform: "discord", principalId: "discord:user-a", summary: "Channel A only." });
    const leakedB = await memory.buildContext({ conversationKey: channelB, principalId: "discord:user-a", platform: "discord", task: "continue" });
    const leakedUser = await memory.buildContext({ conversationKey: otherUser, principalId: "discord:user-b", platform: "discord", task: "continue" });
    assert.equal(leakedB, "");
    assert.equal(leakedUser, "");
    const own = await memory.buildContext({ conversationKey: channelA, principalId: "discord:user-a", platform: "discord", task: "continue" });
    assert.match(own, /secret plan for channel A/);
  });
});

test("/forget clears only the current conversation", async () => {
  await withTemp(async (root) => {
    const userMemory = new FileUserMemoryStore(join(root, "facts"));
    const memory = serviceFor(root, userMemory);
    const key = conversationMemoryKey({ platform: "discord", userId: "user-a", channelId: "channel-a" });
    await memory.recordUserTurn({ conversationKey: key, platform: "discord", principalId: "discord:user-a", text: "hello there" });
    await memory.captureFacts("discord:user-a", "remember that I prefer Thai");
    const reply = await memory.handleCommand({
      text: "/forget",
      conversationKey: key,
      principalId: "discord:user-a",
      platform: "discord",
    });
    assert.match(reply ?? "", /Cleared this conversation/);
    const context = await memory.buildContext({
      conversationKey: key,
      principalId: "discord:user-a",
      platform: "discord",
      task: "hello?",
      includeUserMemory: false,
    });
    assert.equal(context, "");
    assert.ok((await userMemory.list("discord:user-a")).length >= 1);
  });
});

test("secrets are redacted before conversation turns are stored", async () => {
  await withTemp(async (root) => {
    const store = new FileConversationStore(join(root, "conversations"));
    const key = conversationMemoryKey({ platform: "api", userId: "owner", channelId: "session-1" });
    await store.appendTurn(key, "api", {
      role: "user",
      text: "My API key is sk-abcdefghijklmnopqrstuvwxyz and password=hunter2",
    });
    const record = await store.read(key, "api");
    const stored = record.turns[0]?.text ?? "";
    assert.doesNotMatch(stored, /sk-abcdefghijklmnopqrstuvwxyz/);
    assert.doesNotMatch(stored, /hunter2/);
    assert.match(stored, /\[REDACTED\]/);
  });
});

test("browser follow-ups keep the last page URL and title", async () => {
  await withTemp(async (root) => {
    const memory = serviceFor(root);
    const key = conversationMemoryKey({ platform: "discord", userId: "user-a", channelId: "channel-a" });
    await memory.recordAssistantTurn({
      conversationKey: key,
      platform: "discord",
      principalId: "discord:user-a",
      summary: "Task completed.",
      observations: [{
        stepId: "open",
        tool: "browser.observe",
        ok: true,
        evidenceId: "ev-1",
        preview: '{"url":"https://example.test/search","title":"Results"}',
        truncated: false,
      }],
    });
    const context = await memory.buildContext({
      conversationKey: key,
      principalId: "discord:user-a",
      platform: "discord",
      task: "click the second result",
    });
    assert.match(context, /https:\/\/example.test\/search/);
    assert.match(context, /Results/);
    assert.match(context, /browser.observe/);
  });
});

test("Thai memory commands are recognized", async () => {
  await withTemp(async (root) => {
    const memory = serviceFor(root, new FileUserMemoryStore(join(root, "facts")));
    const key = conversationMemoryKey({ platform: "discord", userId: "user-a", channelId: "channel-a" });
    const saved = await memory.handleCommand({
      text: "จำไว้ว่า ฉันชอบคำตอบภาษาไทย",
      conversationKey: key,
      principalId: "discord:user-a",
      platform: "discord",
    });
    assert.match(saved ?? "", /จำไว้แล้ว|Remembered/);
    const shown = await memory.handleCommand({
      text: "/memory",
      conversationKey: key,
      principalId: "discord:user-a",
      platform: "discord",
    });
    assert.match(shown ?? "", /คำตอบภาษาไทย|Thai|preference/i);
    const forgotten = await memory.handleCommand({
      text: "ลืมบทสนทนา",
      conversationKey: key,
      principalId: "discord:user-a",
      platform: "discord",
    });
    assert.match(forgotten ?? "", /ลบ|Cleared/);
  });
});

test("SofiaAgent feeds durable conversation memory into the next API turn", async () => {
  await withTemp(async (root) => {
    const memory = serviceFor(root);
    const contexts: string[] = [];
    const agent = new SofiaAgent({
      provider: {
        generate: async (request) => {
          contexts.push(request.context ?? "");
          return { text: `Answer: ${request.task}` };
        },
      },
      router: { select: () => route, markUnhealthy: () => undefined },
      reviewer: { review: async () => ({ approved: true, reason: "Output verified." }) },
      conversationMemory: memory,
    });
    await agent.run({ task: "My project is called Sofia", sessionId: "owner:conversation-history", principalId: "owner" });
    await agent.run({ task: "What is my project called?", sessionId: "owner:conversation-history", principalId: "owner" });
    assert.doesNotMatch(contexts[0] ?? "", /My project is called Sofia/);
    assert.match(contexts[1] ?? "", /My project is called Sofia/);
    assert.match(contexts[1] ?? "", /Answer: My project is called Sofia/);
  });
});
