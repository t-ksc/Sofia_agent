import assert from "node:assert/strict";
import test from "node:test";
import { SofiaApiError } from "../../sdk/client.js";
import {
  createTelegramMessagingRuntime,
  reportTelegramRunCompletion,
  reportTelegramRunProgress,
  parseTelegramChatAllowlist,
  parseTelegramUserAllowlist,
} from "./telegram-runtime.js";

test("Telegram allowlists accept numeric user IDs and signed chat IDs", () => {
  assert.deepEqual([...parseTelegramUserAllowlist("123, 456")], ["123", "456"]);
  assert.deepEqual([...parseTelegramChatAllowlist("-100123, 456")], ["-100123", "456"]);
});

test("Telegram allowlists reject empty, malformed and duplicate IDs", () => {
  assert.throws(() => parseTelegramUserAllowlist(""), /valid numeric IDs/);
  assert.throws(() => parseTelegramUserAllowlist("123,abc"), /valid numeric IDs/);
  assert.throws(() => parseTelegramUserAllowlist("123,123"), /duplicate IDs/);
  assert.throws(() => parseTelegramChatAllowlist("-1, -1"), /duplicate IDs/);
});

test("Telegram integration remains disabled unless explicitly enabled", () => {
  const warnings: string[] = [];
  const runtime = createTelegramMessagingRuntime({
    TELEGRAM_BOT_TOKEN: "1234567890:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi",
    TELEGRAM_ALLOWED_USER_IDS: "123",
    TELEGRAM_ALLOWED_CHAT_IDS: "123",
    SOFIA_API_KEY: "test-key",
    SOFIA_API_BASE_URL: "https://sofia.example.invalid",
  }, "/tmp/sofia-test", (message) => warnings.push(message));
  assert.equal(runtime, undefined);
  assert.deepEqual(warnings, []);
});

test("incomplete Telegram configuration fails closed without stopping API startup", () => {
  const warnings: string[] = [];
  const runtime = createTelegramMessagingRuntime({
    SOFIA_MESSAGING_ENABLED: "true",
    TELEGRAM_BOT_TOKEN: "configured",
  }, "/tmp/sofia-test", (message) => warnings.push(message));
  assert.equal(runtime, undefined);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0]!, /configured/);
});

test("owner-only Telegram mode requires one matching private user and chat identity", async () => {
  const warnings: string[] = [];
  const base = {
    SOFIA_MESSAGING_ENABLED: "true",
    TELEGRAM_BOT_TOKEN: "1234567890:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi",
    TELEGRAM_ALLOWED_USER_IDS: "123",
    TELEGRAM_ALLOWED_CHAT_IDS: "123",
    SOFIA_OWNER_TELEGRAM_USER_ID: "123",
    SOFIA_OWNER_TELEGRAM_CHAT_ID: "123",
    SOFIA_API_KEY: "test-key",
    SOFIA_API_BASE_URL: "https://sofia.example.invalid",
  };
  const runtime = createTelegramMessagingRuntime(base, "/tmp/sofia-test", (message) => warnings.push(message));
  assert.ok(runtime);
  await runtime.stop();
  assert.deepEqual(warnings, []);

  const rejected = createTelegramMessagingRuntime({
    ...base,
    TELEGRAM_ALLOWED_USER_IDS: "123,456",
  }, "/tmp/sofia-test", (message) => warnings.push(message));
  assert.equal(rejected, undefined);
  assert.match(warnings.at(-1) ?? "", /only the owner ID/);
});

test("owner-only Telegram mode rejects group chats and mismatched owner IDs", () => {
  const warnings: string[] = [];
  const runtime = createTelegramMessagingRuntime({
    SOFIA_MESSAGING_ENABLED: "true",
    TELEGRAM_BOT_TOKEN: "1234567890:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi",
    TELEGRAM_ALLOWED_USER_IDS: "123",
    TELEGRAM_ALLOWED_CHAT_IDS: "-100123",
    SOFIA_OWNER_TELEGRAM_USER_ID: "123",
    SOFIA_OWNER_TELEGRAM_CHAT_ID: "-100123",
    SOFIA_API_KEY: "test-key",
    SOFIA_API_BASE_URL: "https://sofia.example.invalid",
  }, "/tmp/sofia-test", (message) => warnings.push(message));
  assert.equal(runtime, undefined);
  assert.match(warnings[0] ?? "", /matching private user and chat IDs/);
});

test("complete Telegram configuration constructs a runtime without starting network polling", async () => {
  const warnings: string[] = [];
  const runtime = createTelegramMessagingRuntime({
    SOFIA_MESSAGING_ENABLED: "true",
    TELEGRAM_BOT_TOKEN: "1234567890:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi",
    TELEGRAM_ALLOWED_USER_IDS: "123",
    TELEGRAM_ALLOWED_CHAT_IDS: "123",
    SOFIA_API_KEY: "test-key",
    SOFIA_API_BASE_URL: "https://sofia.example.invalid",
  }, "/tmp/sofia-test", (message) => warnings.push(message));
  assert.ok(runtime);
  await runtime.stop();
  assert.deepEqual(warnings, []);
});


test("Telegram owner progress reporter sends bounded live event batches and stops at terminal status", async () => {
  const sent: Array<{ conversationId: string; text: string }> = [];
  const cursors: number[] = [];
  let calls = 0;
  await reportTelegramRunProgress({
    runId: "run-progress",
    conversationId: "owner-private-chat",
    getEvents: async (_id, after) => {
      cursors.push(after);
      calls += 1;
      return calls === 1
        ? { next: 2, status: "running", events: [
            { type: "run.started", message: "Started" },
            { type: "tool.completed", message: "Updated package.json" },
          ] }
        : { next: 2, status: "completed", events: [] };
    },
    send: async (message) => { sent.push({ conversationId: message.conversationId, text: message.text }); return true; },
    pollIntervalMs: 1,
    maxDurationMs: 100,
  });
  assert.deepEqual(cursors, [0, 2]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.conversationId, "owner-private-chat");
  assert.match(sent[0]?.text ?? "", /tool.completed/);
  assert.match(sent[0]?.text ?? "", /Updated package.json/);
});

test("Telegram owner progress reporter fails closed when event polling fails", async () => {
  const sent: string[] = [];
  const warnings: string[] = [];
  await reportTelegramRunProgress({
    runId: "run-progress-failed",
    conversationId: "owner-private-chat",
    getEvents: async () => { throw new Error("private API response"); },
    send: async (message) => { sent.push(message.text); return true; },
    onWarning: (event) => warnings.push(event),
    maxDurationMs: 100,
  });
  assert.deepEqual(sent, []);
  assert.deepEqual(warnings, ["telegram_progress_poll_failed run_id=run-progress-failed"]);
});

test("Telegram run completion sends the real completed output to the originating chat", async () => {
  const sent: Array<{ conversationId: string; text: string }> = [];
  const warnings: string[] = [];
  const events: string[] = [];
  await reportTelegramRunCompletion({
    runId: "run-123",
    conversationId: "chat-456",
    waitForRun: async (id, options) => {
      assert.equal(id, "run-123");
      assert.equal(options.timeoutMs, 30 * 60 * 1_000);
      assert.equal(options.intervalMs, 1_000);
      return { id, status: "completed", result: { output: "สวัสดีจาก Sofia" } };
    },
    send: async (message) => {
      sent.push({ conversationId: message.conversationId, text: message.text });
      return true;
    },
    onWarning: (event) => warnings.push(event),
    onEvent: (event) => events.push(event),
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.conversationId, "chat-456");
  assert.match(sent[0]?.text ?? "", /Sofia completed the task/);
  assert.match(sent[0]?.text ?? "", /สวัสดีจาก Sofia/);
  assert.deepEqual(warnings, []);
  assert.deepEqual(events, [
    "telegram_run_terminal run_id=run-123 status=completed",
    "telegram_run_result_delivered run_id=run-123",
  ]);
});

test("Telegram run completion reports failed runs without exposing internal error details", async () => {
  const sent: Array<{ conversationId: string; text: string }> = [];
  const events: string[] = [];
  await reportTelegramRunCompletion({
    runId: "run-789",
    conversationId: "chat-456",
    waitForRun: async (id) => ({ id, status: "failed", error: "provider_http_402_insufficient_credits" }),
    send: async (message) => {
      sent.push({ conversationId: message.conversationId, text: message.text });
      return true;
    },
    onEvent: (event) => events.push(event),
  });
  assert.deepEqual(events, [
    "telegram_run_terminal run_id=run-789 status=failed",
    "telegram_run_result_delivered run_id=run-789",
  ]);
  assert.match(sent[0]?.text ?? "", /task failed/i);
  assert.match(sent[0]?.text ?? "", /Reason: provider_http_402_insufficient_credits/);
  assert.doesNotMatch(sent[0]?.text ?? "", /Bearer secret-token/);
});


test("Telegram run completion classifies API polling failures without logging error messages", async () => {
  const sent: Array<{ conversationId: string; text: string }> = [];
  const warnings: string[] = [];
  const events: string[] = [];
  await reportTelegramRunCompletion({
    runId: "run-api-failure",
    conversationId: "chat-456",
    waitForRun: async () => { throw new Error("Timed out waiting for Sofia job after repeated transient API errors.", { cause: new SofiaApiError("sensitive response body must not be logged", 503) }); },
    send: async (message) => {
      sent.push({ conversationId: message.conversationId, text: message.text });
      return true;
    },
    onWarning: (event) => warnings.push(event),
    onEvent: (event) => events.push(event),
  });
  assert.deepEqual(warnings, ["telegram_run_wait_failed run_id=run-api-failure kind=api_http_503"]);
  assert.deepEqual(events, ["telegram_run_status_notice_delivered run_id=run-api-failure"]);
  assert.equal(sent.length, 1);
  assert.match(sent[0]?.text ?? "", /could not retrieve the final result/);
  assert.doesNotMatch(warnings.join(" "), /sensitive response body/);
});

test("Telegram run completion records timeout and failed delivery separately", async () => {
  const warnings: string[] = [];
  await reportTelegramRunCompletion({
    runId: "run-timeout",
    conversationId: "chat-456",
    waitForRun: async () => { throw new Error("Timed out waiting for Sofia job."); },
    send: async () => false,
    onWarning: (event) => warnings.push(event),
  });
  assert.deepEqual(warnings, [
    "telegram_run_wait_failed run_id=run-timeout kind=timeout",
    "telegram_completion_delivery_failed run_id=run-timeout",
  ]);
});
