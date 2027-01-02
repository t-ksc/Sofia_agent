import assert from "node:assert/strict";
import test from "node:test";
import type { JobRuntime } from "../../brain/job-runtime.js";
import type { ChatMessageDeduplicator } from "../chat-adapter.js";
import type { VerifiedDiscordMessage } from "./discord.js";
import { createDiscordSharedChatHandler } from "./discord-shared-chat-handler.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileConversationStore } from "../../memory/conversation-store.js";
import { ConversationMemoryService } from "../../memory/service.js";
import { loadConversationMemoryConfig } from "../../memory/config.js";
import { conversationMemoryKey } from "../../memory/conversation-key.js";
import { browserScreenshotStore } from "../../browser/screenshot-store.js";
import type { DiscordOutboundPayload } from "./discord-multipart.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("sofia-discord-shot"),
]);

function harness() {
  const submissions: Array<Record<string, unknown>> = [];
  const sent: Array<{ channelId: string; text: string; interactionId?: string }> = [];
  const delivered: string[] = [];
  const jobs = new Map<string, Record<string, unknown>>();
  let nextId = 0;
  const runtime = {
    async submit(input: Record<string, unknown>) {
      submissions.push(input);
      const id = "job-" + (++nextId);
      jobs.set(id, { id, status: "completed", result: { summary: "verified result" } });
      return { id, status: "queued" };
    },
    async get(id: string) { return jobs.get(id); },
    async list() { return []; },
    async markNotificationDelivered(id: string) { delivered.push(id); },
  } as unknown as JobRuntime;
  const claims = new Set<string>();
  const deduplicator: ChatMessageDeduplicator = {
    claim(key) { if (claims.has(key)) return false; claims.add(key); return true; },
    release(key) { claims.delete(key); },
  };
  const sender = {
    async sendMessage(channelId: string, text: string, _replyTo?: string, interactionId?: string) {
      sent.push({ channelId, text, ...(interactionId ? { interactionId } : {}) });
      return { messageId: "sent-" + sent.length };
    },
  };
  const controller = new AbortController();
  const create = () => createDiscordSharedChatHandler({
    runtime,
    sender,
    deduplicator,
    allowedUserIds: new Set(["user-1", "user-2"]),
    allowedChannelIds: new Set(["channel-1", "channel-2"]),
    signal: controller.signal,
    pollIntervalMs: 0,
  });
  return { submissions, sent, delivered, create };
}

function message(id: string, userId: string, channelId: string, content: string): VerifiedDiscordMessage {
  return {
    signatureVerified: true,
    id,
    channelId,
    author: { id: userId, username: userId, bot: false },
    content,
    createdAt: Date.now(),
    attachments: [],
  };
}

test("Discord run requests use the shared chat dispatcher and preserve session-scoped jobs", async () => {
  const h = harness();
  const handle = h.create();
  const reply = await handle(message("interaction-1", "user-1", "channel-1", "/run summarize the project"));
  assert.match(reply ?? "", /รับคำขอแล้วครับ กำลังเริ่มทำงาน/);
  assert.equal(h.submissions.length, 1);
  assert.equal(h.submissions[0]?.task, "summarize the project");
  assert.equal(h.submissions[0]?.ownerKeyId, "discord:user-1");
  assert.equal(h.submissions[0]?.notificationChannelId, "channel-1");
  assert.equal(h.submissions[0]?.sessionKey, "7:discord|6:user-1|9:channel-1");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(h.sent.some((item) => item.text.includes("verified result")));
  assert.deepEqual(h.delivered, ["job-1"]);
});

test("concurrent Discord users cannot cross principals, channels, or session memory", async () => {
  const h = harness();
  const handle = h.create();
  await Promise.all([
    handle(message("interaction-a", "user-1", "channel-1", "/run task A")),
    handle(message("interaction-b", "user-2", "channel-2", "/run task B")),
  ]);
  assert.equal(h.submissions.length, 2);
  assert.deepEqual(
    h.submissions.map((item) => [item.ownerKeyId, item.notificationChannelId, item.sessionKey]).sort(),
    [
      ["discord:user-1", "channel-1", "7:discord|6:user-1|9:channel-1"],
      ["discord:user-2", "channel-2", "7:discord|6:user-2|9:channel-2"],
    ].sort(),
  );
});

test("shared Discord handler accepts ordinary natural language and rechecks allowlists", async () => {
  const h = harness();
  const handle = h.create();
  const reply = await handle(message("interaction-3", "user-1", "channel-1", "Please inspect this error"));
  assert.match(reply ?? "", /รับคำขอแล้วครับ กำลังเริ่มทำงาน/);
  const denied = await handle(message("interaction-4", "outsider", "channel-1", "/run do something"));
  assert.equal(denied, "Access denied.");
  assert.equal(h.submissions.length, 1);
});

test("Discord follow-up jobs receive durable conversation history from the previous turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "sofia-discord-memory-"));
  try {
    const h = harness();
    const config = { ...loadConversationMemoryConfig({}), enabled: true };
    const memory = new ConversationMemoryService({
      store: new FileConversationStore(join(root, "conversations"), config),
      config,
    });
    const handle = createDiscordSharedChatHandler({
      runtime: {
        async submit(input: Record<string, unknown>) {
          h.submissions.push(input);
          const id = "job-" + h.submissions.length;
          return { id, status: "queued" };
        },
        async get(id: string) {
          return { id, status: "completed", result: { summary: "Bangkok is sunny today." }, snapshot: { observations: [] } };
        },
        async list() { return []; },
        async markNotificationDelivered() {},
      } as unknown as JobRuntime,
      sender: {
        async sendMessage() { return { messageId: "sent" }; },
      },
      deduplicator: {
        claim() { return true; },
        release() {},
      },
      allowedUserIds: new Set(["user-1"]),
      allowedChannelIds: new Set(["channel-1"]),
      signal: new AbortController().signal,
      pollIntervalMs: 0,
      conversationMemory: memory,
    });
    await handle(message("m1", "user-1", "channel-1", "What's the weather in Bangkok today?"));
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const context = await memory.buildContext({
        conversationKey: conversationMemoryKey({
          platform: "discord",
          tenantId: "discord:user-1",
          userId: "user-1",
          channelId: "channel-1",
          conversationId: "channel-1",
        }),
        principalId: "discord:user-1",
        platform: "discord",
        task: "and tomorrow?",
      });
      if (context.includes("Bangkok is sunny today")) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await handle(message("m2", "user-1", "channel-1", "and tomorrow?"));
    assert.equal(h.submissions.length, 2);
    assert.match(String(h.submissions[1]?.context ?? ""), /What's the weather in Bangkok today\?/);
    assert.match(String(h.submissions[1]?.context ?? ""), /Bangkok is sunny today/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test("Discord completed browser jobs reply with the real answer and attach screenshots", async () => {
  const sent: Array<{ text: string; files?: number }> = [];
  const jobs = new Map<string, Record<string, unknown>>();
  const handle = createDiscordSharedChatHandler({
    runtime: {
      async submit() {
        jobs.set("job-weather", {
          id: "job-weather",
          status: "completed",
          result: { summary: "ที่ระยองตอนนี้อุณหภูมิ 31C อากาศมีเมฆบางส่วน" },
          snapshot: { runId: "brain-weather", observations: [] },
        });
        browserScreenshotStore.captureFromToolResult("brain-weather", "discord:user-1", { imageBase64: PNG.toString("base64") });
        return { id: "job-weather", status: "queued" };
      },
      async get(id: string) { return jobs.get(id); },
      async list() { return []; },
      async markNotificationDelivered() {},
    } as unknown as JobRuntime,
    sender: {
      async sendMessage(_channelId: string, text: string) {
        sent.push({ text });
        return { messageId: "sent-text" };
      },
      async sendPayload(_channelId: string, payload: DiscordOutboundPayload) {
        sent.push({ text: payload.content, files: payload.files?.length ?? 0 });
        return { messageId: "sent-file" };
      },
    },
    deduplicator: { claim() { return true; }, release() {} },
    allowedUserIds: new Set(["user-1"]),
    allowedChannelIds: new Set(["channel-1"]),
    signal: new AbortController().signal,
    pollIntervalMs: 0,
  });
  await handle(message("weather-1", "user-1", "channel-1", "เปิด Google แล้วค้นหาอากาศที่ระยอง"));
  for (let attempt = 0; attempt < 40 && sent.length === 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.text ?? "", /31C/);
  assert.doesNotMatch(sent[0]?.text ?? "", /Sofia completed the task|Task completed/);
  assert.equal(sent[0]?.files, 1);
});
