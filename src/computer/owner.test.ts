import assert from "node:assert/strict";
import test from "node:test";
import { loadComputerUseConfig } from "./config.js";
import { parseLiveComputerCommand } from "./intent.js";
import { MemoryComputerSurface } from "./memory-surface.js";
import { ComputerOwnerError, ComputerOwnerGate, ownerPrincipalsFromEnv } from "./owner.js";
import { ScriptedComputerPlanner } from "./planner.js";
import { LiveComputerRuntime } from "./runtime.js";
import { ChatApprovalBroker } from "../integrations/messaging/chat-approval.js";

test("desktop and live computer use are gated to the owner", async () => {
  const runtime = new LiveComputerRuntime({
    config: loadComputerUseConfig({ SOFIA_LIVE_CU: "true" }),
    owners: new ComputerOwnerGate(["discord:owner"]),
    surfaceFactory: () => new MemoryComputerSurface(),
    planner: new ScriptedComputerPlanner([{ actions: [], done: true }]),
  });
  await assert.rejects(
    () => runtime.startSession({
      principalId: "discord:stranger",
      channelKey: "discord:chan",
      task: "open files",
      mode: "act",
    }),
    ComputerOwnerError,
  );

  const announcements: string[] = [];
  const handled = await runtime.handleChat({
    text: "/live open the terminal",
    principalId: "discord:stranger",
    channelKey: "discord:chan",
    userId: "stranger",
    platform: "discord",
    announce: async (text) => { announcements.push(text); },
  });
  assert.equal(handled, true);
  assert.match(announcements[0] ?? "", /owner/);
  assert.equal(runtime.sessionForChannel("discord:chan"), undefined);
});

test("owner chat can start live computer use and /stop issues a live-view URL", async () => {
  const runtime = new LiveComputerRuntime({
    config: { ...loadComputerUseConfig({ SOFIA_LIVE_CU: "true" }), publicBaseUrl: "https://sofia.example" },
    owners: new ComputerOwnerGate(["discord:owner"]),
    surfaceFactory: () => new MemoryComputerSurface(),
    planner: new ScriptedComputerPlanner([
      { actions: [{ type: "wait", ms: 40 }] },
      { actions: [], done: true },
    ]),
  });
  const announcements: string[] = [];
  await runtime.handleChat({
    text: "/live open https://example.test",
    principalId: "discord:owner",
    channelKey: "discord:chan",
    userId: "owner",
    platform: "discord",
    announce: async (text) => { announcements.push(text); },
  });
  assert.match(announcements[0] ?? "", /https:\/\/sofia\.example\/live\/[a-f0-9]{48}/);
  await runtime.handleChat({
    text: "/stop",
    principalId: "discord:owner",
    channelKey: "discord:chan",
    userId: "owner",
    platform: "discord",
    announce: async (text) => { announcements.push(text); },
  });
  assert.match(announcements.at(-1) ?? "", /Paused/);
  runtime.sessionForChannel("discord:chan")?.stop();
});

test("safety tools never auto-approve, even for owners", async () => {
  const broker = new ChatApprovalBroker({
    timeoutMs: 1_000,
    autoApproveMode: "owner",
    ownerPrincipals: ["discord:owner"],
  });
  broker.bindTarget({
    platform: "api",
    userId: "discord:owner",
    channelId: "run-1",
    principalId: "discord:owner",
    brainRunId: "run-1",
  });
  broker.registerAdapter({
    platform: "api",
    supportsButtons: false,
    sendApprovalPrompt: async () => undefined,
    sendImage: async () => undefined,
  });
  const pending = broker.requestApproval({
    runId: "run-1",
    principalId: "discord:owner",
    toolName: "computer.send",
    input: { type: "click", name: "Send" },
    actionHash: "abc",
    risk: "high",
  });
  const listed = await waitForPending(broker, "discord:owner");
  assert.equal(listed.length, 1);
  broker.decide({
    approvalId: String(listed[0]?.id),
    decision: "deny",
    platform: "api",
    userId: "discord:owner",
    channelId: "run-1",
    principalId: "discord:owner",
  });
  assert.equal(await pending, false);
});

test("computer owner gate ignores ordinary Telegram and Discord allowlists", () => {
  assert.deepEqual(ownerPrincipalsFromEnv({
    TELEGRAM_ALLOWED_USER_IDS: "111,222",
    DISCORD_ALLOWED_USER_IDS: "333,444",
  } as NodeJS.ProcessEnv), []);
});

test("computer owner gate accepts explicitly configured owner identities across channels", () => {
  assert.deepEqual(ownerPrincipalsFromEnv({
    SOFIA_OWNER_TELEGRAM_USER_IDS: "111,222",
    SOFIA_OWNER_DISCORD_USER_IDS: "333",
    SOFIA_OWNER_PRINCIPALS: "api:primary",
  } as NodeJS.ProcessEnv), ["api:primary", "discord:333", "telegram:111", "telegram:222"]);
});

test("guide and live intents are recognized, including Thai teach-me phrasing", () => {
  assert.deepEqual(parseLiveComputerCommand("สอนฉันทำ เปิดไฟล์", false), { kind: "guide", task: "เปิดไฟล์" });
  assert.deepEqual(parseLiveComputerCommand("/live open chrome", false), { kind: "live", task: "open chrome" });
  assert.deepEqual(parseLiveComputerCommand("now click save", true), { kind: "steer", text: "now click save" });
});

async function waitForPending(broker: ChatApprovalBroker, principalId: string) {
  for (let i = 0; i < 20; i += 1) {
    const listed = broker.listPending(principalId);
    if (listed.length) return listed;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return broker.listPending(principalId);
}
