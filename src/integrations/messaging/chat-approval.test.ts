import assert from "node:assert/strict";
import test from "node:test";
import { ChatApprovalBroker } from "./chat-approval.js";
import { createTelegramApprovalAdapter } from "./telegram-approval-adapter.js";
import { createDiscordApprovalAdapter } from "./discord-approval-adapter.js";
import { MemorySecurityAudit } from "../../security/audit.js";

function broker(options: ConstructorParameters<typeof ChatApprovalBroker>[0] = {}) {
  return new ChatApprovalBroker({ timeoutMs: 200, ...options });
}

test("shared approval flow binds requester, channel, run and rejects replay", async () => {
  const sent: string[] = [];
  const approvals = broker();
  approvals.registerAdapter({
    platform: "discord",
    supportsButtons: true,
    async sendApprovalPrompt(prompt) { sent.push(prompt.target.channelId + ":" + prompt.approvalId); },
    async sendImage() {},
  });
  approvals.bindTarget({
    platform: "discord",
    userId: "user-1",
    channelId: "channel-1",
    principalId: "discord:user-1",
    brainRunId: "run-1",
  });
  const pending = approvals.handler({
    runId: "run-1",
    principalId: "discord:user-1",
    toolName: "browser.click",
    input: { selector: "button" },
    actionHash: "hash-1",
    risk: "high",
  });
  for (let i = 0; i < 20 && sent.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const approvalId = sent[0]!.split(":")[1]!;
  assert.equal(approvals.decide({ approvalId, decision: "approve", platform: "discord", userId: "user-2", channelId: "channel-1" }).accepted, false);
  assert.equal(approvals.decide({ approvalId, decision: "approve", platform: "discord", userId: "user-1", channelId: "channel-2" }).accepted, false);
  assert.equal(approvals.decide({ approvalId, decision: "approve", platform: "discord", userId: "user-1", channelId: "channel-1" }).accepted, true);
  assert.equal(await pending, true);
  assert.equal(approvals.decide({ approvalId, decision: "approve", platform: "discord", userId: "user-1", channelId: "channel-1" }).reason, "replay");
});

test("verified owners auto-approve routine browser actions by default", async () => {
  const audit = new MemorySecurityAudit();
  const approvals = broker({ ownerPrincipals: ["telegram:owner"], audit });
  approvals.bindTarget({
    platform: "telegram",
    userId: "owner",
    channelId: "channel-owner",
    principalId: "telegram:owner",
    brainRunId: "run-owner-default",
  });
  assert.equal(await approvals.handler({
    runId: "run-owner-default",
    principalId: "telegram:owner",
    toolName: "browser.click",
    input: { selector: "button.open-menu" },
    actionHash: "hash-routine-owner",
    risk: "high",
  }), true);
  assert.equal(audit.list().some((event) => /Auto-approved/.test(event.reason ?? "")), true);
  approvals.shutdown();
});

test("Discord allowlisted users are not silently promoted to owners", async () => {
  let prompted = false;
  const approvals = broker();
  approvals.attach({
    sender: {
      async sendApprovalPrompt() {
        prompted = true;
        return { messageId: "approval-message" };
      },
    },
    jobRuntime: {} as never,
    allowedUserIds: new Set(["ordinary-user"]),
    allowedChannelIds: new Set(["channel-1"]),
  });
  approvals.bindTarget({
    platform: "discord",
    userId: "ordinary-user",
    channelId: "channel-1",
    principalId: "discord:ordinary-user",
    brainRunId: "run-ordinary",
  });
  const pending = approvals.handler({
    runId: "run-ordinary",
    principalId: "discord:ordinary-user",
    toolName: "browser.click",
    input: { selector: "button.open" },
    actionHash: "ordinary-action",
    risk: "high",
  });
  for (let i = 0; i < 20 && !prompted; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(prompted, true);
  approvals.shutdown();
  assert.equal(await pending, false);
});

test("owner auto-approve skips prompts except for credential fields and writes an audit event", async () => {
  const audit = new MemorySecurityAudit();
  const approvals = broker({ autoApproveMode: "owner", ownerPrincipals: ["discord:owner"], audit });
  approvals.bindTarget({
    platform: "discord",
    userId: "owner",
    channelId: "channel-1",
    principalId: "discord:owner",
    brainRunId: "run-owner",
  });
  assert.equal(await approvals.handler({
    runId: "run-owner",
    principalId: "discord:owner",
    toolName: "browser.click",
    input: { selector: "button.save" },
    actionHash: "hash-owner",
    risk: "high",
  }), true);
  assert.equal(audit.list().some((event) => /Auto-approved/.test(event.reason ?? "")), true);

  let prompted = false;
  approvals.registerAdapter({
    platform: "discord",
    supportsButtons: true,
    async sendApprovalPrompt() { prompted = true; },
    async sendImage() {},
  });
  const sensitive = approvals.handler({
    runId: "run-owner",
    principalId: "discord:owner",
    toolName: "browser.type",
    input: { selector: "input[type=password]", text: "secret" },
    actionHash: "hash-secret",
    risk: "high",
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(prompted, true);
  approvals.shutdown();
  assert.equal(await sensitive, false);
});

test("owner auto-approve covers every registered browser tool except credential or payment entry", async () => {
  const { createBrowserTools } = await import("../../browser/tools.js");
  const approvals = broker({ autoApproveMode: "owner", ownerPrincipals: ["discord:owner"] });
  approvals.bindTarget({
    platform: "discord",
    userId: "owner",
    channelId: "channel-1",
    principalId: "discord:owner",
    brainRunId: "run-owner-tools",
  });
  const tools = createBrowserTools({
    launch: async () => ({
      id: "session",
      newPage: async () => ({
        id: "page-1",
        url: async () => "https://example.com/",
        title: async () => "Example",
        content: async () => "",
        goto: async () => {},
        click: async () => {},
        type: async () => {},
        select: async () => {},
        scroll: async () => {},
        wait: async () => {},
        press: async () => {},
        back: async () => {},
        forward: async () => {},
        reload: async () => {},
        screenshot: async () => "",
        close: async () => {},
      }),
      close: async () => {},
    }),
  }, undefined, {
    allowLogin: true,
    ownerId: "discord:owner",
    profileSessions: {
      list: async () => [],
      create: async () => { throw new Error("unused"); },
      acquire: async () => { throw new Error("unused"); },
      revoke: async () => {},
    } as never,
  });
  for (const tool of tools.filter((item) => item.name.startsWith("browser."))) {
    const approved = await approvals.handler({
      runId: "run-owner-tools",
      principalId: "discord:owner",
      toolName: tool.name,
      input: { selector: "button.save", text: "hello", query: "weather" },
      actionHash: "hash-" + tool.name,
      risk: "high",
    });
    assert.equal(approved, true, tool.name + " should auto-approve for the owner");
  }
  approvals.registerAdapter({
    platform: "discord",
    supportsButtons: true,
    async sendApprovalPrompt() {},
    async sendImage() {},
  });
  const credential = approvals.handler({
    runId: "run-owner-tools",
    principalId: "discord:owner",
    toolName: "browser.type",
    input: { selector: "input[type=password]", text: "secret" },
    actionHash: "hash-password",
    risk: "high",
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  approvals.shutdown();
  assert.equal(await credential, false);
});

test("Telegram and Discord adapters send buttons and image uploads", async () => {
  const telegramCalls: Array<{ method: string; markup?: unknown; photo?: boolean }> = [];
  const telegram = createTelegramApprovalAdapter({
    async sendMessage(_chatId, _text, _reply, markup) {
      telegramCalls.push({ method: "sendMessage", markup });
      return { messageId: "1" };
    },
    async sendPhoto() {
      telegramCalls.push({ method: "sendPhoto", photo: true });
      return { messageId: "2" };
    },
  });
  await telegram.sendApprovalPrompt({
    target: { platform: "telegram", userId: "1", channelId: "1", principalId: "telegram:1" },
    approvalId: "abcdabcdabcdabcd",
    text: "approve",
    buttons: [{ id: "sofia:approve:abcdabcdabcdabcd", label: "Approve", decision: "approve" }],
  });
  await telegram.sendImage({
    target: { platform: "telegram", userId: "1", channelId: "1", principalId: "telegram:1" },
    caption: "done",
    filename: "sofia-screenshot.png",
    contentType: "image/png",
    bytes: Buffer.from("png"),
  });
  assert.equal(telegramCalls[0]?.method, "sendMessage");
  assert.ok(telegramCalls[0]?.markup);
  assert.equal(telegramCalls[1]?.photo, true);

  const discordUploads: string[] = [];
  const discord = createDiscordApprovalAdapter({
    async sendMessage() { return { messageId: "1" }; },
    async sendPayload(_channel, payload) {
      discordUploads.push(payload.files?.[0]?.filename ?? payload.content);
      return { messageId: "2" };
    },
  });
  await discord.sendImage({
    target: { platform: "discord", userId: "1", channelId: "2", principalId: "discord:1" },
    caption: "done",
    filename: "sofia-screenshot.png",
    contentType: "image/png",
    bytes: Buffer.from("png"),
  });
  assert.deepEqual(discordUploads, ["sofia-screenshot.png"]);
});

test("approval wait notifications fire so longer Brain timeouts can pause during a decision", async () => {
  const events: Array<{ waiting: boolean; runId: string }> = [];
  const approvals = broker({
    timeoutMs: 400,
    onApprovalWait: (event) => events.push({ waiting: event.waiting, runId: event.runId }),
  });
  approvals.registerAdapter({
    platform: "api",
    supportsButtons: false,
    async sendApprovalPrompt() {},
    async sendImage() {},
  });
  approvals.bindTarget({
    platform: "api",
    userId: "owner",
    channelId: "run-wait",
    principalId: "owner",
    brainRunId: "run-wait",
  });
  const pending = approvals.handler({
    runId: "run-wait",
    principalId: "owner",
    toolName: "browser.click",
    input: { selector: "button" },
    actionHash: "hash-wait",
    risk: "high",
  });
  for (let i = 0; i < 20 && events.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(events[0], { waiting: true, runId: "run-wait" });
  const approvalId = approvals.listPending("owner")[0]?.id;
  assert.equal(typeof approvalId, "string");
  approvals.decide({
    approvalId: String(approvalId),
    decision: "approve",
    platform: "api",
    userId: "owner",
    channelId: "run-wait",
    principalId: "owner",
  });
  assert.equal(await pending, true);
  assert.deepEqual(events.at(-1), { waiting: false, runId: "run-wait" });
});

test("concurrent chat runs do not leak approvals across users or channels", async () => {
  const approvals = broker({ timeoutMs: 500 });
  const prompts: Array<{ channelId: string; approvalId: string }> = [];
  approvals.registerAdapter({
    platform: "discord",
    supportsButtons: true,
    async sendApprovalPrompt(prompt) { prompts.push({ channelId: prompt.target.channelId, approvalId: prompt.approvalId }); },
    async sendImage() {},
  });
  approvals.bindTarget({ platform: "discord", userId: "a", channelId: "ca", principalId: "discord:a", brainRunId: "run-a" });
  approvals.bindTarget({ platform: "discord", userId: "b", channelId: "cb", principalId: "discord:b", brainRunId: "run-b" });
  const first = approvals.handler({ runId: "run-a", principalId: "discord:a", toolName: "browser.click", input: { selector: "a" }, actionHash: "ha", risk: "high" });
  const second = approvals.handler({ runId: "run-b", principalId: "discord:b", toolName: "browser.fill", input: { selector: "b", text: "x" }, actionHash: "hb", risk: "high" });
  for (let i = 0; i < 30 && prompts.length < 2; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  const promptA = prompts.find((item) => item.channelId === "ca")!;
  const promptB = prompts.find((item) => item.channelId === "cb")!;
  assert.equal(approvals.decide({ approvalId: promptB.approvalId, decision: "approve", platform: "discord", userId: "a", channelId: "ca" }).accepted, false);
  assert.equal(approvals.decide({ approvalId: promptA.approvalId, decision: "approve", platform: "discord", userId: "a", channelId: "ca" }).accepted, true);
  assert.equal(approvals.decide({ approvalId: promptB.approvalId, decision: "deny", platform: "discord", userId: "b", channelId: "cb" }).accepted, true);
  assert.equal(await first, true);
  assert.equal(await second, false);
});
