import assert from "node:assert/strict";
import test from "node:test";
import { parseScheduleRequest } from "./parse-schedule.js";
import { parseMonitorRequest } from "./parse-monitor.js";
import { parseAssistantCommand } from "./commands.js";
import { zonedParts } from "./time.js";

const now = new Date("2026-10-16T03:00:00.000Z"); // 10:00 Asia/Bangkok, Friday

test("parses Thai morning recurring news summary", () => {
  const parsed = parseScheduleRequest("ทุกเช้า 7 โมงสรุปข่าวให้", { now, timeZone: "Asia/Bangkok" });
  assert.ok(parsed);
  assert.equal(parsed?.kind, "cron");
  assert.equal(parsed?.cron, "0 7 * * *");
  assert.equal(parsed?.timeZone, "Asia/Bangkok");
  assert.match(parsed?.task ?? "", /สรุปข่าว/);
});

test("parses Thai one-off reminder for tomorrow 9:00 Bangkok", () => {
  const parsed = parseScheduleRequest("เตือนฉันพรุ่งนี้ 9 โมง", { now, timeZone: "Asia/Bangkok" });
  assert.ok(parsed);
  assert.equal(parsed?.kind, "once");
  const local = zonedParts(new Date(parsed!.runAt!), "Asia/Bangkok");
  assert.equal(local.day, 17);
  assert.equal(local.hour, 9);
  assert.equal(local.minute, 0);
});

test("parses English Monday recurring check with default morning hour", () => {
  const parsed = parseScheduleRequest("every Monday check X", { now, timeZone: "Asia/Bangkok" });
  assert.ok(parsed);
  assert.equal(parsed?.kind, "cron");
  assert.equal(parsed?.cron, "0 9 * * 1");
  assert.match(parsed?.task ?? "", /check X/i);
});

test("parses English remind me tomorrow at 9", () => {
  const parsed = parseScheduleRequest("remind me tomorrow at 9", { now, timeZone: "Asia/Bangkok" });
  assert.equal(parsed?.kind, "once");
  const local = zonedParts(new Date(parsed!.runAt!), "Asia/Bangkok");
  assert.equal(local.hour, 9);
});

test("ordinary tasks are not treated as schedules", () => {
  assert.equal(parseScheduleRequest("summarize the news", { now }), undefined);
  assert.equal(parseScheduleRequest("check X", { now }), undefined);
});

test("parses Thai and English monitor requests", () => {
  const price = parseMonitorRequest("บอกฉันถ้าราคา BTC ลดต่ำกว่า 100");
  assert.equal(price?.kind, "threshold");
  assert.equal(price?.threshold, 100);
  assert.equal(price?.comparator, "lt");
  const page = parseMonitorRequest("ถ้าเว็บนี้เปลี่ยนให้บอก https://example.com");
  assert.equal(page?.kind, "change");
  const english = parseMonitorRequest("tell me if price of ETH drops below 2000");
  assert.equal(english?.kind, "threshold");
  assert.equal(english?.threshold, 2000);
});

test("parses schedule management commands", () => {
  assert.deepEqual(parseAssistantCommand("/schedules"), { type: "list" });
  assert.deepEqual(parseAssistantCommand("/unschedule abc"), { type: "unschedule", id: "abc" });
  assert.deepEqual(parseAssistantCommand("/pause abc"), { type: "pause", id: "abc" });
  assert.deepEqual(parseAssistantCommand("/unpause abc"), { type: "resume", id: "abc" });
});
