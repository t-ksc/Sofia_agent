import assert from "node:assert/strict";
import test from "node:test";
import type { JobRecord, JobRuntime } from "../brain/job-runtime.js";
import type { ChatMessageDeduplicator } from "../integrations/chat-adapter.js";
import type { VerifiedDiscordMessage } from "../integrations/messaging/discord.js";
import { createDiscordMessageHandler } from "./discord-message-handler.js";

const JOB_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function message(userId: string, channelId: string, content: string): VerifiedDiscordMessage {
  return {
    signatureVerified: true,
    id: "123456789012345678",
    channelId,
    author: { id: userId, username: userId, bot: false },
    content,
    createdAt: Date.now(),
    attachments: [],
  };
}

function harness() {
  const calls: Array<{ method: string; id?: string }> = [];
  const sent: string[] = [];
  const job: JobRecord = {
    id: JOB_ID,
    status: "queued",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    task: "owned job",
    ownerKeyId: "discord:111111111111111111",
  };
  const runtime = {
    async get(id: string) {
      calls.push({ method: "get", id });
      return id === JOB_ID ? job : undefined;
    },
    async cancel(id: string) {
      calls.push({ method: "cancel", id });
      return true;
    },
    async resume(id: string) {
      calls.push({ method: "resume", id });
      return { ...job, status: "running" as const };
    },
    async submit() {
      calls.push({ method: "submit" });
      return job;
    },
    async list() {
      return [];
    },
  } as unknown as JobRuntime;
  const sender = {
    async sendMessage(_channelId: string, text: string) {
      sent.push(text);
      return { messageId: "sent-1" };
    },
  };
  const deduplicator: ChatMessageDeduplicator = {
    claim() { return true; },
    release() {},
  };
  const handle = createDiscordMessageHandler({
    jobRuntime: runtime,
    sender,
    deduplicator,
    allowedUserIds: new Set(["111111111111111111"]),
    allowedChannelIds: new Set(["222222222222222222"]),
    signal: new AbortController().signal,
  });
  return { calls, sent, handle, job };
}

test("unauthorized Discord users cannot invoke /status, /cancel, or /resume", async () => {
  const h = harness();
  for (const command of ["/status", "/cancel", "/resume"] as const) {
    await h.handle(message("999999999999999999", "222222222222222222", command + " " + JOB_ID));
  }
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.sent, []);
});

test("unauthorized Discord channels cannot invoke /status, /cancel, or /resume", async () => {
  const h = harness();
  for (const command of ["/status", "/cancel", "/resume"] as const) {
    await h.handle(message("111111111111111111", "333333333333333333", command + " " + JOB_ID));
  }
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.sent, []);
});

test("allowlisted users can invoke voice-unrelated commands only in allowlisted channels", async () => {
  const h = harness();
  await h.handle({
    ...message("111111111111111111", "777777777777777777", "/status " + JOB_ID),
    guildId: "444444444444444444",
  });
  assert.deepEqual(h.calls, []);
});

test("allowlisted Discord users can still read owned job status", async () => {
  const h = harness();
  await h.handle(message("111111111111111111", "222222222222222222", "/status " + JOB_ID));
  assert.deepEqual(h.calls, [{ method: "get", id: JOB_ID }]);
  assert.match(h.sent[0] ?? "", /Sofia job status: queued/);
});

test("allowlisted Discord users can resume a reconciling job that still has a snapshot", async () => {
  const h = harness();
  h.job.status = "reconciling";
  h.job.snapshot = {} as JobRecord["snapshot"];
  await h.handle(message("111111111111111111", "222222222222222222", "/resume " + JOB_ID));
  assert.deepEqual(h.calls, [{ method: "get", id: JOB_ID }, { method: "resume", id: JOB_ID }]);
  assert.match(h.sent[0] ?? "", /Resume requested for job/);
});
