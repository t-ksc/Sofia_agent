import type { AssistantScheduler } from "./assistant-scheduler.js";
import { parseMonitorRequest } from "./parse-monitor.js";
import { describeParsedSchedule, parseScheduleRequest } from "./parse-schedule.js";
import type { AssistantDestination } from "./store.js";
import { formatZoned } from "./time.js";
import { scheduleEmptyNotice } from "../persona/i18n.js";

export type AssistantCommand =
  | { type: "list" }
  | { type: "unschedule"; id: string }
  | { type: "pause"; id: string }
  | { type: "resume"; id: string }
  | { type: "help" };

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

export function parseAssistantCommand(raw: string): AssistantCommand | undefined {
  const text = normalize(raw);
  const lower = text.toLowerCase();
  if (
    lower === "/schedules" || lower === "/schedule" || lower === "/monitors" ||
    lower === "list schedules" || text === "ตารางงาน" || text === "ดูตารางงาน" || text === "รายการตาราง"
  ) {
    return { type: "list" };
  }
  if (lower === "/schedules help" || lower === "/schedule help") return { type: "help" };

  const unschedule = text.match(/^(?:\/unschedule|\/unmonitor|unschedule|ยกเลิกตาราง)\s+(\S+)$/i);
  if (unschedule?.[1]) return { type: "unschedule", id: unschedule[1] };

  const pause = text.match(/^(?:\/pause|pause schedule|หยุดตาราง)\s+(\S+)$/i);
  if (pause?.[1]) return { type: "pause", id: pause[1] };

  const resume = text.match(/^(?:\/unpause|\/schedule-resume|resume schedule|เปิดตาราง)\s+(\S+)$/i);
  if (resume?.[1]) return { type: "resume", id: resume[1] };

  return undefined;
}

export function assistantCommandHelp(): string {
  return [
    "Schedule commands / คำสั่งตารางงาน:",
    "/schedules — list schedules and monitors",
    "/unschedule <id> — delete a schedule or monitor",
    "/pause <id> — pause",
    "/unpause <id> — resume a paused schedule",
    "Examples: ทุกเช้า 7 โมงสรุปข่าวให้ · เตือนฉันพรุ่งนี้ 9 โมง · every Monday check X",
    "Monitors: บอกฉันถ้าราคา X ลดต่ำกว่า Y · ถ้าเว็บนี้เปลี่ยนให้บอก",
  ].join("\n");
}

function formatList(listed: Awaited<ReturnType<AssistantScheduler["list"]>>): string {
  if (listed.schedules.length === 0 && listed.monitors.length === 0) {
    return scheduleEmptyNotice();
  }
  const lines = ["Schedules / ตารางงาน:"];
  for (const item of listed.schedules) {
    lines.push(
      "- " + item.id.slice(0, 8) + " [" + item.status + "] " + item.task +
      " · next " + formatZoned(new Date(item.nextRunAt), item.timeZone),
    );
  }
  if (listed.monitors.length) {
    lines.push("Monitors / ตัวเฝ้าดู:");
    for (const item of listed.monitors) {
      lines.push("- " + item.id.slice(0, 8) + " [" + item.status + "] " + item.condition);
    }
  }
  lines.push("Use the full id with /unschedule, /pause, or /unpause.");
  const ids = [...listed.schedules, ...listed.monitors].map((item) => item.id);
  if (ids.length) lines.push(ids.join("\n"));
  return lines.join("\n");
}

function resolveId(
  listed: Awaited<ReturnType<AssistantScheduler["list"]>>,
  raw: string,
): string | undefined {
  const needle = raw.trim().toLowerCase();
  const items = [...listed.schedules, ...listed.monitors];
  const exact = items.find((item) => item.id.toLowerCase() === needle);
  if (exact) return exact.id;
  const prefix = items.filter((item) => item.id.toLowerCase().startsWith(needle));
  return prefix.length === 1 ? prefix[0]?.id : undefined;
}

export async function handleAssistantChat(input: {
  text: string;
  destination: AssistantDestination;
  scheduler: AssistantScheduler;
  now?: Date;
}): Promise<string | undefined> {
  const command = parseAssistantCommand(input.text);
  if (command?.type === "help") return assistantCommandHelp();
  if (command?.type === "list") return formatList(await input.scheduler.list(input.destination.ownerKeyId));
  if (command && (command.type === "unschedule" || command.type === "pause" || command.type === "resume")) {
    const listed = await input.scheduler.list(input.destination.ownerKeyId);
    const id = resolveId(listed, command.id);
    if (!id) return "Unknown schedule id. Send /schedules to list them.";
    if (command.type === "unschedule") {
      const removed = await input.scheduler.remove(id, input.destination.ownerKeyId);
      return removed ? "Removed " + id + "." : "Unknown schedule id.";
    }
    const updated = await input.scheduler.setStatus(
      id,
      input.destination.ownerKeyId,
      command.type === "pause" ? "paused" : "enabled",
    );
    if (!updated) return "Unknown schedule id.";
    return (command.type === "pause" ? "Paused " : "Resumed ") + id + ".";
  }

  const monitor = parseMonitorRequest(input.text);
  if (monitor) {
    const created = await input.scheduler.createMonitor(monitor, input.destination);
    return "Monitor saved (" + created.id + "). " + monitor.summary + ". Sofia will check periodically and notify only when the condition is met or the state changes.";
  }

  const schedule = parseScheduleRequest(input.text, input.now ? { now: input.now } : {});
  if (schedule) {
    const created = await input.scheduler.createSchedule(schedule, input.destination);
    return "Schedule saved (" + created.id + "). " + describeParsedSchedule(schedule);
  }
  return undefined;
}
