import assert from "node:assert/strict";
import test from "node:test";
import type { JobRecord, JobRuntime } from "../brain/job-runtime.js";
import type { DiscordGatewayTransport } from "../integrations/messaging/discord-gateway-transport.js";
import type { VerifiedDiscordMessage } from "../integrations/messaging/discord.js";
import { createDiscordVoiceRuntime } from "./runtime.js";

function message(content: string, extras: Partial<VerifiedDiscordMessage> = {}): VerifiedDiscordMessage {
  return {
    signatureVerified: true,
    id: "123456789012345678",
    channelId: "222222222222222222",
    guildId: "333333333333333333",
    author: { id: "111111111111111111", username: "owner", bot: false },
    content,
    createdAt: Date.now(),
    attachments: [],
    ...extras,
  };
}

test("voice runtime joins the caller's current channel and shares Discord conversation identity", async () => {
  const sent: string[] = [];
  const jobs: Array<{ task: string; context?: string }> = [];
  const gateway = {
    getBotUserId: () => "999999999999999999",
    getUserVoiceChannelId: (guildId: string, userId: string) =>
      guildId === "333333333333333333" && userId === "111111111111111111" ? "444444444444444444" : undefined,
    findGuildIdForUser: () => "333333333333333333",
    listVoiceMembers: () => ["111111111111111111", "999999999999999999"],
    sendGatewayPayload: () => true,
    createVoiceAdapterCreator: () => () => ({ sendPayload: () => true, destroy() {} }),
    onVoiceDispatch: () => () => undefined,
  } as unknown as DiscordGatewayTransport;
  const runtime = {
    async submit(input: { task: string; context?: string }) {
      jobs.push({ task: input.task, context: input.context });
      return {
        id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        status: "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        task: input.task,
        result: { summary: "สวัสดีค่ะ" },
      } as JobRecord;
    },
    async get() {
      return {
        id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        status: "completed",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        task: "hi",
        result: { summary: "สวัสดีค่ะ" },
      } as JobRecord;
    },
    async list() { return []; },
    async cancel() { return true; },
    async resume() { throw new Error("unused"); },
  } as unknown as JobRuntime;

  const voice = await createDiscordVoiceRuntime({
    gateway,
    jobRuntime: runtime,
    sender: { async sendMessage(_channelId, text) { sent.push(text); return { messageId: "1" }; } },
    allowedUserIds: new Set(["111111111111111111"]),
    allowedChannelIds: new Set(["222222222222222222"]),
    signal: new AbortController().signal,
    config: {
      open: false,
      autoLeave: true,
      silenceMs: 800,
      minUtteranceMs: 400,
      maxUtteranceMs: 20_000,
      spokenWaitMs: 6_000,
      stt: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "whisper-1" },
      tts: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "tts-1", voice: "alloy" },
    },
    speechToText: { async transcribe() { return "สวัสดี"; } },
    textToSpeech: { async synthesize() { return { bytes: new Uint8Array([1, 2]), mimeType: "audio/mpeg" }; } },
    connectVoice: async () => ({
      async play() {},
      stopPlayback() {},
      destroy() {},
    }),
  });

  assert.equal(await voice.handleMessage(message("เข้าห้องเสียง")), true);
  assert.equal(voice.isSessionActive("333333333333333333"), true);
  assert.match(sent[0] ?? "", /โซเฟียเข้าห้องเสียงแล้วค่ะ/);
  assert.equal(await voice.handleMessage(message("วันนี้อากาศเป็นอย่างไร")), true);
  assert.equal(jobs[0]?.task, "วันนี้อากาศเป็นอย่างไร");
  assert.match(jobs[0]?.context ?? "", /Discord voice conversation/);
  assert.equal(await voice.handleMessage(message("/leave")), true);
  assert.equal(voice.isSessionActive("333333333333333333"), false);
  await voice.stop();
});

test("voice runtime uses REST voice-state fallback when the cache is empty", async () => {
  const sent: string[] = [];
  const gateway = {
    getBotUserId: () => "999999999999999999",
    getUserVoiceChannelId: () => undefined,
    async resolveUserVoiceChannelId() { return "444444444444444444"; },
    findGuildIdForUser: () => "333333333333333333",
    listVoiceMembers: () => ["111111111111111111"],
    sendGatewayPayload: () => true,
    createVoiceAdapterCreator: () => () => ({ sendPayload: () => true, destroy() {} }),
    onVoiceDispatch: () => () => undefined,
  } as unknown as DiscordGatewayTransport;
  const voice = await createDiscordVoiceRuntime({
    gateway,
    jobRuntime: { async submit() { throw new Error("no"); }, async get() { return undefined; }, async list() { return []; }, async cancel() { return false; }, async resume() { throw new Error("no"); } } as unknown as JobRuntime,
    sender: { async sendMessage(_channelId, text) { sent.push(text); return { messageId: "1" }; } },
    allowedUserIds: new Set(["111111111111111111"]),
    allowedChannelIds: new Set(["222222222222222222"]),
    signal: new AbortController().signal,
    config: {
      open: false,
      autoLeave: true,
      silenceMs: 800,
      minUtteranceMs: 400,
      maxUtteranceMs: 20_000,
      spokenWaitMs: 6_000,
      stt: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "whisper-1" },
      tts: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "tts-1", voice: "alloy" },
    },
    speechToText: { async transcribe() { return "สวัสดี"; } },
    textToSpeech: { async synthesize() { return { bytes: new Uint8Array([1, 2]), mimeType: "audio/mpeg" }; } },
    connectVoice: async () => ({ async play() {}, stopPlayback() {}, destroy() {} }),
  });
  assert.equal(await voice.handleMessage(message("/join")), true);
  assert.equal(voice.isSessionActive("333333333333333333"), true);
  assert.match(sent[0] ?? "", /โซเฟียเข้าห้องเสียงแล้วค่ะ/);
  await voice.stop();
});

test("voice runtime refuses join when the caller is not in a voice channel", async () => {
  const sent: string[] = [];
  const gateway = {
    getBotUserId: () => "9",
    getUserVoiceChannelId: () => undefined,
    findGuildIdForUser: () => undefined,
    listVoiceMembers: () => [],
    sendGatewayPayload: () => true,
    createVoiceAdapterCreator: () => () => ({ sendPayload: () => true, destroy() {} }),
    onVoiceDispatch: () => () => undefined,
  } as unknown as DiscordGatewayTransport;
  const voice = await createDiscordVoiceRuntime({
    gateway,
    jobRuntime: { async submit() { throw new Error("no"); }, async get() { return undefined; }, async list() { return []; }, async cancel() { return false; }, async resume() { throw new Error("no"); } } as unknown as JobRuntime,
    sender: { async sendMessage(_channelId, text) { sent.push(text); return { messageId: "1" }; } },
    allowedUserIds: new Set(["111111111111111111"]),
    allowedChannelIds: new Set(["222222222222222222"]),
    signal: new AbortController().signal,
    config: {
      open: false,
      autoLeave: true,
      silenceMs: 800,
      minUtteranceMs: 400,
      maxUtteranceMs: 20_000,
      spokenWaitMs: 6_000,
      stt: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "whisper-1" },
      tts: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "tts-1", voice: "alloy" },
    },
    connectVoice: async () => ({ async play() {}, stopPlayback() {}, destroy() {} }),
  });
  assert.equal(await voice.handleMessage(message("/join")), true);
  assert.match(sent[0] ?? "", /เข้าห้องเสียงก่อน/);
  assert.match(sent[0] ?? "", /ค่ะ/);
  await voice.stop();
});
