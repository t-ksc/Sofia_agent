import assert from "node:assert/strict";
import test from "node:test";
import { generateKeyPairSync, sign } from "node:crypto";
import type { JobRecord, JobRuntime } from "../../brain/job-runtime.js";
import type { ChatMessageDeduplicator } from "../chat-adapter.js";
import { DiscordApprovalBroker } from "./discord-approval.js";
import { createDiscordMessageHandler } from "../../api/discord-message-handler.js";
import { createDiscordInteractionTransport } from "./discord-interaction-transport.js";
import { createDiscordGatewayTransport } from "./discord-gateway-transport.js";
import { browserScreenshotStore } from "../../browser/screenshot-store.js";
import type { VerifiedDiscordMessage } from "./discord.js";
import type { DiscordOutboundPayload } from "./discord-multipart.js";
import { RegistryToolGateway } from "../../brain/registry-tool-gateway.js";
import { defaultPolicy } from "../../security/policy.js";
import type { WorkspaceRuntime } from "../../platform/runtime.js";

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("sofia-screenshot"),
]);
const USER_A = "111111111111111111";
const USER_B = "222222222222222222";
const CHANNEL_A = "333333333333333333";
const CHANNEL_B = "444444444444444444";

function message(userId: string, channelId: string, content: string, extra: Partial<VerifiedDiscordMessage> = {}): VerifiedDiscordMessage {
  return {
    signatureVerified: true,
    id: extra.id ?? String(Date.now()) + userId.slice(-4),
    channelId,
    author: { id: userId, username: userId, bot: false },
    content,
    createdAt: Date.now(),
    attachments: [],
    ...extra,
  };
}

function runtimeStub() {
  return {
    async cwd() { return process.cwd(); },
    async readFile() { return ""; },
    async writeFile() {},
    async listFiles() { return []; },
    async git() { return { code: 0, stdout: "", stderr: "" }; },
  } as unknown as WorkspaceRuntime;
}

class FakeJobs {
  jobs = new Map<string, JobRecord>();
  async submit(input: { task: string; principalId?: string; ownerKeyId?: string; notificationChannelId?: string }) {
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-" + String(this.jobs.size + 1).padStart(12, "0");
    const record: JobRecord = {
      id,
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      task: input.task,
      ownerKeyId: input.ownerKeyId,
      notificationChannelId: input.notificationChannelId,
      snapshot: { runId: "run-" + id, task: input.task } as JobRecord["snapshot"],
    };
    this.jobs.set(id, record);
    return record;
  }
  async get(id: string) { return this.jobs.get(id); }
  async list() { return [...this.jobs.values()]; }
  async cancel(id: string) {
    const job = this.jobs.get(id);
    if (!job || job.status !== "running") return false;
    job.status = "cancelled";
    return true;
  }
  async resume(id: string) { return this.jobs.get(id)!; }
  async markNotificationDelivered() {}
}

function harness(timeoutMs = 400) {
  const jobs = new FakeJobs();
  const sent: Array<{ channelId: string; text: string; payload?: DiscordOutboundPayload }> = [];
  const broker = new DiscordApprovalBroker({ timeoutMs });
  const sender = {
    async sendMessage(channelId: string, text: string) {
      sent.push({ channelId, text });
      return { messageId: "msg-" + sent.length };
    },
    async sendPayload(channelId: string, payload: DiscordOutboundPayload) {
      sent.push({ channelId, text: payload.content, payload });
      return { messageId: "msg-" + sent.length };
    },
  };
  broker.attach({
    sender: {
      async sendApprovalPrompt(prompt) {
        return sender.sendPayload(prompt.channelId, { content: prompt.content, components: prompt.components });
      },
    },
    jobRuntime: jobs as unknown as JobRuntime,
    allowedUserIds: new Set([USER_A, USER_B]),
    allowedChannelIds: new Set([CHANNEL_A, CHANNEL_B]),
  });
  const claims = new Set<string>();
  const deduplicator: ChatMessageDeduplicator = {
    claim(key) { if (claims.has(key)) return false; claims.add(key); return true; },
    release(key) { claims.delete(key); },
  };
  const handle = createDiscordMessageHandler({
    jobRuntime: jobs as unknown as JobRuntime,
    sender,
    deduplicator,
    allowedUserIds: new Set([USER_A, USER_B]),
    allowedChannelIds: new Set([CHANNEL_A, CHANNEL_B]),
    signal: new AbortController().signal,
    approvalBroker: broker,
  });
  return { jobs, sent, broker, handle, sender };
}

async function startApproval(h: ReturnType<typeof harness>, userId: string, channelId: string, runId: string) {
  const job = await h.jobs.submit({
    task: "click the button",
    principalId: "discord:" + userId,
    ownerKeyId: "discord:" + userId,
    notificationChannelId: channelId,
  });
  job.snapshot = { ...(job.snapshot ?? {}), runId } as JobRecord["snapshot"];
  h.broker.bindJob({ jobId: job.id, userId, channelId, principalId: "discord:" + userId });
  const pending = h.broker.handler({
    runId,
    principalId: "discord:" + userId,
    toolName: "browser.click",
    input: { pageId: "page-1", selector: "button#save", text: "password=super-secret" },
    actionHash: "hash-" + runId,
    risk: "high",
  });
  for (let i = 0; i < 40 && !h.sent.some((item) => item.channelId === channelId && item.text.includes("Approval ID:")); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const prompt = [...h.sent].reverse().find((item) => item.channelId === channelId && item.text.includes("Approval ID:"));
  const approvalId = /Approval ID: ([a-f0-9]+)/.exec(prompt?.text ?? "")?.[1];
  assert.ok(approvalId, "approval prompt should include an ID");
  assert.match(prompt?.text ?? "", /browser.click/);
  assert.match(prompt?.text ?? "", /button#save/);
  assert.match(prompt?.text ?? "", /\[REDACTED\]|password=\[REDACTED\]/);
  assert.doesNotMatch(prompt?.text ?? "", /super-secret/);
  return { job, pending, approvalId: approvalId! };
}

test("Discord approval succeeds for the original user and channel", async () => {
  const h = harness();
  const started = await startApproval(h, USER_A, CHANNEL_A, "run-success");
  await h.handle(message(USER_A, CHANNEL_A, "/approve " + started.approvalId));
  assert.equal(await started.pending, true);
});

test("Discord approval denial blocks the browser action", async () => {
  const h = harness();
  const started = await startApproval(h, USER_A, CHANNEL_A, "run-deny");
  await h.handle(message(USER_A, CHANNEL_A, "", { componentCustomId: "sofia:deny:" + started.approvalId }));
  assert.equal(await started.pending, false);
});

test("wrong Discord user or channel cannot approve", async () => {
  const h = harness();
  const started = await startApproval(h, USER_A, CHANNEL_A, "run-wrong");
  await h.handle(message(USER_B, CHANNEL_A, "/approve " + started.approvalId));
  await h.handle(message(USER_A, CHANNEL_B, "/approve " + started.approvalId));
  await h.handle(message("999999999999999999", CHANNEL_A, "/approve " + started.approvalId));
  await h.handle(message(USER_A, CHANNEL_A, "/approve " + started.approvalId));
  assert.equal(await started.pending, true);
});

test("approval IDs are single-use and reject replay", async () => {
  const h = harness();
  const started = await startApproval(h, USER_A, CHANNEL_A, "run-replay");
  await h.handle(message(USER_A, CHANNEL_A, "/approve " + started.approvalId));
  assert.equal(await started.pending, true);
  await h.handle(message(USER_A, CHANNEL_A, "/approve " + started.approvalId));
  assert.match(h.sent.at(-1)?.text ?? "", /already used|already/i);
});

test("approval times out closed", async () => {
  const h = harness(40);
  const started = await startApproval(h, USER_A, CHANNEL_A, "run-timeout");
  assert.equal(await started.pending, false);
});

test("cancelling a job denies a pending Discord approval", async () => {
  const h = harness();
  const started = await startApproval(h, USER_A, CHANNEL_A, "run-cancel");
  await h.handle(message(USER_A, CHANNEL_A, "/cancel " + started.job.id));
  assert.equal(await started.pending, false);
});

test("API principals never receive Discord approval prompts", async () => {
  const h = harness();
  const approved = await h.broker.handler({
    runId: "api-run",
    principalId: "api-key-owner",
    toolName: "browser.click",
    input: { selector: "button" },
    actionHash: "api-hash",
    risk: "high",
  });
  assert.equal(approved, false);
  assert.equal(h.sent.length, 0);
});

test("concurrent Discord approvals stay bound to their own user and channel", async () => {
  const h = harness();
  const first = await startApproval(h, USER_A, CHANNEL_A, "run-a");
  const second = await startApproval(h, USER_B, CHANNEL_B, "run-b");
  await h.handle(message(USER_A, CHANNEL_A, "/approve " + second.approvalId));
  await h.handle(message(USER_B, CHANNEL_B, "/approve " + first.approvalId));
  await h.handle(message(USER_A, CHANNEL_A, "/approve " + first.approvalId));
  await h.handle(message(USER_B, CHANNEL_B, "/deny " + second.approvalId));
  assert.equal(await first.pending, true);
  assert.equal(await second.pending, false);
});

test("slash and Gateway Discord paths upload screenshots only to the originating channel", async () => {
  const h = harness(1_000);
  const jobA = await h.jobs.submit({
    task: "screenshot A",
    ownerKeyId: "discord:" + USER_A,
    notificationChannelId: CHANNEL_A,
  });
  const jobB = await h.jobs.submit({
    task: "screenshot B",
    ownerKeyId: "discord:" + USER_B,
    notificationChannelId: CHANNEL_B,
  });
  jobA.status = "completed";
  jobB.status = "completed";
  jobA.result = { summary: "done A", completed: true } as JobRecord["result"];
  jobB.result = { summary: "done B with imageBase64 AAAA", completed: true } as JobRecord["result"];
  browserScreenshotStore.captureFromToolResult(jobA.snapshot!.runId, "discord:" + USER_A, { imageBase64: PNG.toString("base64") });
  browserScreenshotStore.captureFromToolResult(jobB.snapshot!.runId, "discord:" + USER_B, { imageBase64: PNG.toString("base64") });

  const slashJobs = {
    async submit() { return jobA; },
    async get(id: string) { return id === jobA.id ? jobA : h.jobs.get(id); },
    async list() { return []; },
    async markNotificationDelivered() {},
  };
  const gatewayJobs = {
    async submit() { return jobB; },
    async get(id: string) { return id === jobB.id ? jobB : h.jobs.get(id); },
    async list() { return []; },
    async markNotificationDelivered() {},
  };

  const slashSent: Array<{ channelId: string; payload?: DiscordOutboundPayload; text: string }> = [];
  const gatewaySent: Array<{ channelId: string; payload?: DiscordOutboundPayload; text: string }> = [];
  const slashHandle = createDiscordMessageHandler({
    jobRuntime: slashJobs as unknown as JobRuntime,
    sender: {
      async sendMessage(channelId, text) { slashSent.push({ channelId, text }); return { messageId: "s" }; },
      async sendPayload(channelId, payload) { slashSent.push({ channelId, text: payload.content, payload }); return { messageId: "s" }; },
    },
    deduplicator: { claim: () => true, release() {} },
    allowedUserIds: new Set([USER_A]),
    allowedChannelIds: new Set([CHANNEL_A]),
    signal: new AbortController().signal,
    pollIntervalMs: 0,
  });
  const gatewayHandle = createDiscordMessageHandler({
    jobRuntime: gatewayJobs as unknown as JobRuntime,
    sender: {
      async sendMessage(channelId, text) { gatewaySent.push({ channelId, text }); return { messageId: "g" }; },
      async sendPayload(channelId, payload) { gatewaySent.push({ channelId, text: payload.content, payload }); return { messageId: "g" }; },
    },
    deduplicator: { claim: () => true, release() {} },
    allowedUserIds: new Set([USER_B]),
    allowedChannelIds: new Set([CHANNEL_B]),
    signal: new AbortController().signal,
    pollIntervalMs: 0,
  });

  await slashHandle(message(USER_A, CHANNEL_A, "/run screenshot A", { id: "slash-1" }));
  await gatewayHandle(message(USER_B, CHANNEL_B, "please screenshot B", { id: "gate-1" }));
  for (let i = 0; i < 40 && (!slashSent.some((item) => item.payload?.files?.length) || !gatewaySent.some((item) => item.payload?.files?.length)); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  const slashFile = slashSent.find((item) => item.payload?.files?.length);
  const gatewayFile = gatewaySent.find((item) => item.payload?.files?.length);
  assert.equal(slashFile?.channelId, CHANNEL_A);
  assert.equal(gatewayFile?.channelId, CHANNEL_B);
  assert.equal(Buffer.from(slashFile!.payload!.files![0]!.bytes).includes(Buffer.from("sofia-screenshot")), true);
  assert.equal(slashSent.some((item) => item.channelId === CHANNEL_B), false);
  assert.equal(gatewaySent.some((item) => item.channelId === CHANNEL_A), false);
  assert.equal(slashSent.some((item) => /imageBase64|[A-Za-z0-9+/]{80,}={0,2}/.test(item.text)), false);
  assert.equal(gatewaySent.some((item) => item.text.includes(PNG.toString("base64"))), false);
});

test("interaction transport acknowledges button clicks quickly and uploads multipart screenshots", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyHex = (publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32).toString("hex");
  const sent: Array<{ url: string; contentType?: string; body?: unknown }> = [];
  const transport = createDiscordInteractionTransport({
    publicKeyHex,
    botToken: "BotToken_1234567890.abcdef-XYZ",
    additionalCommandNames: ["approve", "deny"],
    allowedUserIds: [USER_A],
    allowedChannelIds: [CHANNEL_A],
    fetchImpl: async (input, init) => {
      sent.push({
        url: String(input),
        contentType: (init?.headers as Record<string, string> | undefined)?.["content-type"],
        body: init?.body,
      });
      return new Response(JSON.stringify({ id: "987654321098765432" }), { status: 200 });
    },
  });
  let customId = "";
  await transport.start(new AbortController().signal, async (event) => { customId = event.componentCustomId ?? ""; });
  const raw = Buffer.from(JSON.stringify({
    type: 3,
    id: "555555555555555555",
    application_id: "111111111111111111",
    token: "interaction-token-abc",
    channel_id: CHANNEL_A,
    member: { user: { id: USER_A, username: "tester" } },
    data: { custom_id: "sofia:approve:abcdef0123456789", component_type: 2 },
  }));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signatureHex = sign(null, Buffer.concat([Buffer.from(timestamp), raw]), privateKey).toString("hex");
  const started = Date.now();
  const result = await transport.handleRequest({
    headers: { "x-signature-ed25519": signatureHex, "x-signature-timestamp": timestamp },
    rawBody: raw,
  });
  assert.equal(Date.now() - started < 3_000, true);
  assert.deepEqual(result, { status: 200, body: { type: 6 } });
  for (let i = 0; i < 20 && !customId; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(customId, "sofia:approve:abcdef0123456789");
  await transport.sendPayload!(CHANNEL_A, {
    content: "Sofia completed the task.",
    files: [{ filename: "sofia-screenshot.png", contentType: "image/png", bytes: PNG }],
  });
  const upload = sent.find((item) => String(item.contentType).includes("multipart/form-data"));
  assert.ok(upload);
  assert.match(String(upload?.url), /\/channels\/333333333333333333\/messages/);
  const rawBody = upload?.body;
  const body = Buffer.isBuffer(rawBody)
    ? rawBody.toString("utf8")
    : rawBody instanceof Uint8Array
      ? Buffer.from(rawBody).toString("utf8")
      : String(rawBody);
  assert.match(body, /sofia-screenshot\.png/);
  assert.match(body, /image\/png/);
  assert.equal(body.includes(PNG.toString("base64")), false);
  await transport.stop();
});

test("gateway transport can upload a screenshot as a Discord attachment", async () => {
  class FakeSocket extends EventTarget {
    static OPEN = 1;
    readyState = FakeSocket.OPEN;
    send() {}
    close() { this.readyState = 3; }
  }
  const sent: Array<{ contentType?: string; body?: unknown }> = [];
  const transport = createDiscordGatewayTransport({
    botToken: "a".repeat(60),
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    fetchImpl: async (_input, init) => {
      sent.push({
        contentType: (init?.headers as Record<string, string> | undefined)?.["content-type"],
        body: init?.body,
      });
      return new Response(JSON.stringify({ id: "123" }), { status: 200 });
    },
  });
  await transport.start(new AbortController().signal, async () => {});
  await transport.sendPayload!(CHANNEL_A, {
    content: "Sofia completed the task.",
    files: [{ filename: "sofia-screenshot.png", contentType: "image/png", bytes: PNG }],
  });
  assert.match(String(sent[0]?.contentType), /multipart\/form-data/);
  await transport.stop();
});

test("browser screenshot gateway results omit raw base64", async () => {
  const gateway = new RegistryToolGateway({
    runtime: runtimeStub(),
    tools: {
      list: () => [],
      get: (name: string) => name === "browser.screenshot" ? {
        name: "browser.screenshot",
        description: "Capture a screenshot",
        inputSchema: { type: "object", properties: { pageId: { type: "string" } }, required: ["pageId"] },
        execute: async () => ({ imageBase64: PNG.toString("base64") }),
      } : undefined,
    } as never,
  }, { ...defaultPolicy, allowBrowser: true });
  const result = await gateway.execute(
    { tool: "browser.screenshot", input: { pageId: "page-1" } },
    { runId: "shot-run", principalId: "discord:" + USER_A, signal: new AbortController().signal, requireApproval: false, notifyApproval() {} },
  );
  assert.equal(result.ok, true);
  assert.equal(JSON.stringify(result.data).includes(PNG.toString("base64")), false);
  assert.equal((result.data as { screenshotCaptured?: boolean }).screenshotCaptured, true);
  assert.equal(browserScreenshotStore.peek("shot-run", "discord:" + USER_A)?.bytes.includes(Buffer.from("sofia-screenshot")), true);
  browserScreenshotStore.clear("shot-run");
});
