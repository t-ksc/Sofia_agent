import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { createDiscordInteractionTransport } from "./discord-interaction-transport.js";
import { createDiscordGatewayTransport } from "./discord-gateway-transport.js";
import { createDiscordReplySender } from "./discord-reply-sender.js";
import type { JobRuntime } from "../../brain/job-runtime.js";
import { createDiscordVoiceRuntime } from "../../voice/runtime.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const publicKeyHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
const botToken = "BotToken_1234567890.abcdef-XYZ";
const gatewayToken = "a".repeat(60);

function signed(rawBody: Uint8Array, timestamp = String(Math.floor(Date.now() / 1000))) {
  const signatureHex = sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from(rawBody)]), privateKey).toString("hex");
  return { headers: { "x-signature-ed25519": signatureHex, "x-signature-timestamp": timestamp }, rawBody };
}

class FakeSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static latest: FakeSocket | undefined;
  readyState = FakeSocket.CONNECTING;
  sent: string[] = [];
  constructor(_url: string) {
    super();
    FakeSocket.latest = this;
    queueMicrotask(() => { this.readyState = FakeSocket.OPEN; this.dispatchEvent(new Event("open")); });
  }
  send(value: string) { this.sent.push(value); }
  close() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    const event = Object.assign(new Event("close"), { code: 1000 });
    this.dispatchEvent(event);
  }
  server(payload: unknown) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) })); }
}

const joinInteraction = {
  type: 2,
  id: "222222222222222222",
  application_id: "111111111111111111",
  token: "interaction-token-join",
  channel_id: "333333333333333333",
  guild_id: "444444444444444444",
  member: { user: { id: "555555555555555555", username: "owner" } },
  data: { name: "join" },
};

test("HTTP /join defers with type 5 before the handler awaits voice work", async () => {
  let releaseHandler!: () => void;
  const handlerGate = new Promise<void>((resolve) => { releaseHandler = resolve; });
  let handlerStarted = 0;
  const transport = createDiscordInteractionTransport({
    publicKeyHex,
    botToken,
    additionalCommandNames: ["join", "leave"],
    fetchImpl: async () => new Response(JSON.stringify({ id: "987654321" }), { status: 200 }),
  });
  await transport.start(new AbortController().signal, async () => {
    handlerStarted = Date.now();
    await handlerGate;
  });
  const started = Date.now();
  const result = await transport.handleRequest(signed(Buffer.from(JSON.stringify(joinInteraction))));
  const elapsed = Date.now() - started;
  assert.deepEqual(result, { status: 200, body: { type: 5 } });
  assert.ok(elapsed < 250, "HTTP ACK must return before voice work, elapsed=" + elapsed);
  for (let attempt = 0; attempt < 20 && !handlerStarted; attempt++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(handlerStarted >= started);
  releaseHandler();
  await transport.stop();
});

test("HTTP /leave also defers immediately and edits the original interaction reply", async () => {
  const sent: Array<{ url: string; method?: string; body?: string }> = [];
  const transport = createDiscordInteractionTransport({
    publicKeyHex,
    botToken,
    additionalCommandNames: ["join", "leave"],
    fetchImpl: async (input, init) => {
      sent.push({ url: String(input), method: init?.method, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ id: "987654321" }), { status: 200 });
    },
  });
  await transport.start(new AbortController().signal, async (event) => {
    await transport.sendMessage(event.channelId, "โซเฟียออกจากห้องเสียงแล้วค่ะ", undefined, event.id);
  });
  const body = Buffer.from(JSON.stringify({ ...joinInteraction, id: "222222222222222223", data: { name: "leave" } }));
  assert.deepEqual(await transport.handleRequest(signed(body)), { status: 200, body: { type: 5 } });
  for (let attempt = 0; attempt < 30 && sent.length === 0; attempt++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(sent[0]?.url, "https://discord.com/api/v10/webhooks/111111111111111111/interaction-token-join/messages/@original");
  assert.equal(sent[0]?.method, "PATCH");
  assert.match(sent[0]?.body ?? "", /ค่ะ/);
  await transport.stop();
});

test("Gateway INTERACTION_CREATE /join ACKs with type 5 before a delayed voice handler finishes", async () => {
  const callbacks: Array<{ url: string; body: string; at: number }> = [];
  let handlerStarted = 0;
  let releaseHandler!: () => void;
  const handlerGate = new Promise<void>((resolve) => { releaseHandler = resolve; });
  const transport = createDiscordGatewayTransport({
    botToken: gatewayToken,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    additionalCommandNames: ["join", "leave"],
    fetchImpl: async (input, init) => {
      callbacks.push({ url: String(input), body: String(init?.body ?? ""), at: Date.now() });
      return new Response(JSON.stringify({ id: "987654321" }), { status: 200 });
    },
  });
  const controller = new AbortController();
  await transport.start(controller.signal, async (event) => {
    handlerStarted = Date.now();
    await handlerGate;
    await transport.sendMessage(event.channelId, "โซเฟียเข้าห้องเสียงแล้วค่ะ", undefined, event.id);
  });
  const socket = FakeSocket.latest!;
  await new Promise((resolve) => setImmediate(resolve));
  socket.server({ op: 10, d: { heartbeat_interval: 60_000 } });
  socket.server({ op: 0, t: "READY", s: 1, d: { session_id: "session", resume_gateway_url: "wss://gateway.discord.gg/", user: { id: "999999999999999999" } } });
  const receivedAt = Date.now();
  socket.server({ op: 0, t: "INTERACTION_CREATE", s: 2, d: joinInteraction });
  for (let attempt = 0; attempt < 30 && callbacks.length === 0; attempt++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(callbacks[0]?.url, "https://discord.com/api/v10/interactions/222222222222222222/interaction-token-join/callback");
  assert.equal(JSON.parse(callbacks[0]?.body ?? "{}").type, 5);
  assert.ok((callbacks[0]?.at ?? 0) - receivedAt < 250);
  for (let attempt = 0; attempt < 20 && !handlerStarted; attempt++) await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(handlerStarted > 0);
  assert.equal(transport.hasPendingInteraction("222222222222222222"), true);
  releaseHandler();
  for (let attempt = 0; attempt < 20 && transport.hasPendingInteraction("222222222222222222"); attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  controller.abort();
  await transport.stop();
});

test("Gateway /join reply edits the deferred original webhook message", async () => {
  const sent: Array<{ url: string; method?: string; body?: string }> = [];
  const http = createDiscordInteractionTransport({
    publicKeyHex,
    botToken,
    additionalCommandNames: ["join"],
    fetchImpl: async () => new Response(JSON.stringify({ id: "1" }), { status: 200 }),
  });
  const gateway = createDiscordGatewayTransport({
    botToken: gatewayToken,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    additionalCommandNames: ["join", "leave"],
    fetchImpl: async (input, init) => {
      sent.push({ url: String(input), method: init?.method, body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ id: "987654321" }), { status: 200 });
    },
  });
  const sender = createDiscordReplySender(http, gateway);
  const controller = new AbortController();
  await http.start(controller.signal, async () => {});
  await gateway.start(controller.signal, async (event) => {
    await sender.sendMessage(event.channelId, "โซเฟียเข้าห้องเสียงแล้วค่ะ พูดมาได้เลย", undefined, event.id);
  });
  const socket = FakeSocket.latest!;
  await new Promise((resolve) => setImmediate(resolve));
  socket.server({ op: 10, d: { heartbeat_interval: 60_000 } });
  socket.server({ op: 0, t: "READY", s: 1, d: { session_id: "session", resume_gateway_url: "wss://gateway.discord.gg/", user: { id: "999999999999999999" } } });
  socket.server({ op: 0, t: "INTERACTION_CREATE", s: 2, d: joinInteraction });
  for (let attempt = 0; attempt < 40 && !sent.some((item) => item.url.includes("/messages/@original")); attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const original = sent.find((item) => item.url.includes("/messages/@original"));
  assert.equal(original?.method, "PATCH");
  assert.match(original?.body ?? "", /โซเฟียเข้าห้องเสียงแล้วค่ะ/);
  controller.abort();
  await gateway.stop();
  await http.stop();
});

test("Gateway voice-state REST fallback finds the caller when the cache is empty", async () => {
  const transport = createDiscordGatewayTransport({
    botToken: gatewayToken,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetchImpl: async (input) => {
      assert.equal(String(input), "https://discord.com/api/v10/guilds/444444444444444444/voice-states/555555555555555555");
      return new Response(JSON.stringify({ channel_id: "777777777777777777" }), { status: 200 });
    },
  });
  const controller = new AbortController();
  await transport.start(controller.signal, async () => {});
  assert.equal(transport.getUserVoiceChannelId("444444444444444444", "555555555555555555"), undefined);
  assert.equal(await transport.resolveUserVoiceChannelId("444444444444444444", "555555555555555555"), "777777777777777777");
  assert.equal(transport.getUserVoiceChannelId("444444444444444444", "555555555555555555"), "777777777777777777");
  controller.abort();
  await transport.stop();
});

test("voice adapter emits opcode 4 and modern Discord encryption modes remain available", async () => {
  const transport = createDiscordGatewayTransport({
    botToken: gatewayToken,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
  });
  const controller = new AbortController();
  await transport.start(controller.signal, async () => {});
  const socket = FakeSocket.latest!;
  await new Promise((resolve) => setImmediate(resolve));
  socket.server({ op: 10, d: { heartbeat_interval: 60_000 } });
  socket.server({ op: 0, t: "READY", s: 1, d: { session_id: "session", resume_gateway_url: "wss://gateway.discord.gg/", user: { id: "999999999999999999" } } });
  const adapter = transport.createVoiceAdapterCreator("444444444444444444")({
    onVoiceServerUpdate() {},
    onVoiceStateUpdate() {},
    destroy() {},
  });
  assert.equal(adapter.sendPayload({
    op: 4,
    d: { guild_id: "444444444444444444", channel_id: "777777777777777777", self_mute: false, self_deaf: false },
  }), true);
  const voiceState = socket.sent.map((item) => JSON.parse(item)).find((item) => item.op === 4);
  assert.equal(voiceState.d.channel_id, "777777777777777777");
  const voice = await import("@discordjs/voice");
  assert.equal(typeof voice.joinVoiceChannel, "function");
  const crypto = await import("node:crypto");
  assert.equal(crypto.getCiphers().includes("aes-256-gcm"), true);
  controller.abort();
  await transport.stop();
});

test("deferred /join ACK happens before voice connect, then Sofia speaks the Thai greeting", async () => {
  const events: string[] = [];
  let releaseConnect!: () => void;
  const connectGate = new Promise<void>((resolve) => { releaseConnect = resolve; });
  const gateway = createDiscordGatewayTransport({
    botToken: gatewayToken,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    additionalCommandNames: ["join", "leave"],
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.includes("/callback")) events.push("ack:" + JSON.parse(String(init?.body ?? "{}")).type);
      if (url.includes("/messages/@original")) events.push("edit");
      return new Response(JSON.stringify({ id: "987654321" }), { status: 200 });
    },
  });
  const http = createDiscordInteractionTransport({
    publicKeyHex,
    botToken,
    additionalCommandNames: ["join"],
  });
  const sender = createDiscordReplySender(http, gateway);
  const spoken: string[] = [];
  const controller = new AbortController();
  await http.start(controller.signal, async () => {});
  let voice: Awaited<ReturnType<typeof createDiscordVoiceRuntime>> | undefined;
  await gateway.start(controller.signal, async (message) => {
    events.push("handler");
    if (voice) await voice.handleMessage(message);
  });
  const socket = FakeSocket.latest!;
  await new Promise((resolve) => setImmediate(resolve));
  socket.server({ op: 10, d: { heartbeat_interval: 60_000 } });
  socket.server({ op: 0, t: "READY", s: 1, d: { session_id: "session", resume_gateway_url: "wss://gateway.discord.gg/", user: { id: "999999999999999999" } } });
  socket.server({ op: 0, t: "GUILD_CREATE", s: 2, d: {
    id: "444444444444444444",
    voice_states: [{ user_id: "555555555555555555", channel_id: "777777777777777777" }],
  } });
  voice = await createDiscordVoiceRuntime({
    gateway,
    jobRuntime: {
      async submit() { throw new Error("unused"); },
      async get() { return undefined; },
      async list() { return []; },
      async cancel() { return false; },
      async resume() { throw new Error("unused"); },
    } as unknown as JobRuntime,
    sender,
    allowedUserIds: new Set(["555555555555555555"]),
    allowedChannelIds: new Set(["333333333333333333"]),
    signal: controller.signal,
    config: {
      open: false,
      autoLeave: true,
      silenceMs: 800,
      minUtteranceMs: 400,
      maxUtteranceMs: 20_000,
      spokenWaitMs: 6_000,
      stt: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "whisper-1" },
      tts: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "tts-1", voice: "th-TH-PremwadeeNeural" },
    },
    speechToText: { async transcribe() { return "สวัสดี"; } },
    textToSpeech: {
      async synthesize(text) {
        spoken.push(text);
        return { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" };
      },
    },
    connectVoice: async () => {
      events.push("voice");
      await connectGate;
      return {
        async play() {},
        stopPlayback() {},
        destroy() {},
      };
    },
  });
  socket.server({ op: 0, t: "INTERACTION_CREATE", s: 3, d: joinInteraction });
  for (let attempt = 0; attempt < 40 && !events.includes("voice"); attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(events.slice(0, 3), ["ack:5", "handler", "voice"]);
  assert.equal(events.includes("edit"), false);
  releaseConnect();
  for (let attempt = 0; attempt < 40 && !events.includes("edit"); attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(events.includes("edit"), true);
  assert.match(spoken[0] ?? "", /โซเฟียเข้าห้องเสียงแล้วค่ะ/);
  controller.abort();
  await voice.stop();
  await gateway.stop();
  await http.stop();
});

test("Gateway /join waits for deferred ACK before editing @original, even when early PATCH would 404", async () => {
  let acked = false;
  const events: string[] = [];
  const gateway = createDiscordGatewayTransport({
    botToken: gatewayToken,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    additionalCommandNames: ["join", "leave"],
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.includes("/callback")) {
        events.push("callback-start");
        await new Promise((resolve) => setTimeout(resolve, 180));
        acked = true;
        events.push("callback-done");
        return new Response(null, { status: 204 });
      }
      if (url.includes("/messages/@original")) {
        if (!acked) {
          events.push("early-404");
          return new Response(JSON.stringify({ message: "Unknown Webhook", code: 10015 }), { status: 404 });
        }
        events.push("edit");
        return new Response(JSON.stringify({ id: "987654321" }), { status: 200 });
      }
      if (url.includes("/voice-states/")) {
        events.push("voice-state-rest");
        return new Response(JSON.stringify({ channel_id: "777777777777777777" }), { status: 200 });
      }
      return new Response(JSON.stringify({ id: "987654321" }), { status: 200 });
    },
  });
  const http = createDiscordInteractionTransport({ publicKeyHex, botToken, additionalCommandNames: ["join"] });
  const sender = createDiscordReplySender(http, gateway);
  const spoken: string[] = [];
  const controller = new AbortController();
  await http.start(controller.signal, async () => {});
  let voice: Awaited<ReturnType<typeof createDiscordVoiceRuntime>> | undefined;
  await gateway.start(controller.signal, async (message) => {
    events.push("handler");
    if (voice) await voice.handleMessage(message);
  });
  const socket = FakeSocket.latest!;
  await new Promise((resolve) => setImmediate(resolve));
  socket.server({ op: 10, d: { heartbeat_interval: 60_000 } });
  socket.server({ op: 0, t: "READY", s: 1, d: { user: { id: "999999999999999999" } } });
  voice = await createDiscordVoiceRuntime({
    gateway,
    jobRuntime: {
      async submit() { throw new Error("unused"); },
      async get() { return undefined; },
      async list() { return []; },
      async cancel() { return false; },
      async resume() { throw new Error("unused"); },
    } as unknown as JobRuntime,
    sender,
    allowedUserIds: new Set(["555555555555555555"]),
    allowedChannelIds: new Set(["333333333333333333"]),
    signal: controller.signal,
    config: {
      open: false,
      autoLeave: true,
      silenceMs: 800,
      minUtteranceMs: 400,
      maxUtteranceMs: 20_000,
      spokenWaitMs: 6_000,
      stt: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "whisper-1" },
      tts: { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "tts-1", voice: "th-TH-PremwadeeNeural" },
    },
    speechToText: { async transcribe() { return "สวัสดี"; } },
    textToSpeech: {
      async synthesize(text) {
        spoken.push(text);
        return { bytes: new Uint8Array([1, 2, 3]), mimeType: "audio/mpeg" };
      },
    },
    connectVoice: async ({ adapterCreator }) => {
      events.push("voice");
      const adapter = adapterCreator({
        onVoiceServerUpdate() { events.push("voice-server"); },
        onVoiceStateUpdate() { events.push("voice-state"); },
        destroy() {},
      });
      adapter.sendPayload({
        op: 4,
        d: { guild_id: "444444444444444444", channel_id: "777777777777777777", self_mute: false, self_deaf: false },
      });
      socket.server({ op: 0, t: "VOICE_STATE_UPDATE", s: 4, d: {
        guild_id: "444444444444444444",
        user_id: "999999999999999999",
        channel_id: "777777777777777777",
      } });
      socket.server({ op: 0, t: "VOICE_SERVER_UPDATE", s: 5, d: {
        guild_id: "444444444444444444",
        token: "voice-token",
        endpoint: "voice.discord.example",
      } });
      return { async play() {}, stopPlayback() {}, destroy() {} };
    },
  });
  socket.server({ op: 0, t: "INTERACTION_CREATE", s: 3, d: joinInteraction });
  for (let attempt = 0; attempt < 40 && !events.includes("edit"); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(events.includes("early-404"), false);
  assert.equal(events.includes("voice-state-rest"), true);
  assert.deepEqual(events.filter((item) => ["callback-start", "callback-done", "handler", "voice", "edit"].includes(item)), [
    "callback-start",
    "callback-done",
    "handler",
    "voice",
    "edit",
  ]);
  assert.equal(events.includes("voice-state"), true);
  assert.equal(events.includes("voice-server"), true);
  const opcode4 = socket.sent.map((item) => JSON.parse(item)).find((item) => item.op === 4);
  assert.equal(opcode4?.d?.channel_id, "777777777777777777");
  assert.match(spoken[0] ?? "", /โซเฟียเข้าห้องเสียงแล้วค่ะ/);
  controller.abort();
  await voice.stop();
  await gateway.stop();
  await http.stop();
});
