import { nextCronOccurrence } from "../brain/cron-scheduler.js";
import {
  addZonedDays,
  resolveScheduleTimeZone,
  zonedLocalToUtc,
  zonedParts,
} from "./time.js";

export type ParsedScheduleKind = "cron" | "once";

export interface ParsedSchedule {
  kind: ParsedScheduleKind;
  task: string;
  timeZone: string;
  cron?: string;
  runAt?: string;
  summary: string;
}

const THAI_DIGITS: Record<string, string> = {
  "๐": "0", "๑": "1", "๒": "2", "๓": "3", "๔": "4",
  "๕": "5", "๖": "6", "๗": "7", "๘": "8", "๙": "9",
};

const THAI_HOUR_WORDS: Record<string, number> = {
  หนึ่ง: 1, สอง: 2, สาม: 3, สี่: 4, ห้า: 5, หก: 6,
  เจ็ด: 7, แปด: 8, เก้า: 9, สิบ: 10, สิบเอ็ด: 11,
};

const WEEKDAYS: Array<{ dow: number; tokens: string[] }> = [
  { dow: 0, tokens: ["sunday", "sun", "อาทิตย์", "วันอาทิตย์"] },
  { dow: 1, tokens: ["monday", "mon", "จันทร์", "วันจันทร์"] },
  { dow: 2, tokens: ["tuesday", "tue", "อังคาร", "วันอังคาร"] },
  { dow: 3, tokens: ["wednesday", "wed", "พุธ", "วันพุธ"] },
  { dow: 4, tokens: ["thursday", "thu", "พฤหัส", "พฤหัสบดี", "วันพฤหัส"] },
  { dow: 5, tokens: ["friday", "fri", "ศุกร์", "วันศุกร์"] },
  { dow: 6, tokens: ["saturday", "sat", "เสาร์", "วันเสาร์"] },
];

function normalize(text: string): string {
  return text
    .trim()
    .replace(/[๐-๙]/g, (digit) => THAI_DIGITS[digit] ?? digit)
    .replace(/\s+/g, " ");
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

interface ClockTime {
  hour: number;
  minute: number;
}

function parseClock(text: string): ClockTime | undefined {
  const lower = text.toLowerCase();

  const iso = lower.match(/\b([01]?\d|2[0-3])[:.]([0-5]\d)\b/);
  if (iso) return { hour: Number(iso[1]), minute: Number(iso[2]) };

  const ampm = lower.match(/\b([1-9]|1[0-2])(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)\b/);
  if (ampm) {
    let hour = Number(ampm[1]) % 12;
    if ((ampm[3] ?? "").startsWith("p")) hour += 12;
    return { hour, minute: Number(ampm[2] ?? 0) };
  }

  const tum = text.match(/([0-9]{1,2}|หนึ่ง|สอง|สาม|สี่|ห้า|หก)\s*ทุ่ม/);
  if (tum) {
    const raw = tum[1] ?? "";
    const n = THAI_HOUR_WORDS[raw] ?? Number(raw);
    if (n >= 1 && n <= 6) return { hour: 18 + n, minute: 0 };
  }

  const bai = text.match(/บ่าย\s*([0-9]{1,2}|หนึ่ง|สอง|สาม|สี่|ห้า)/);
  if (bai) {
    const raw = bai[1] ?? "";
    const n = THAI_HOUR_WORDS[raw] ?? Number(raw);
    if (n >= 1 && n <= 5) return { hour: 12 + n, minute: 0 };
  }

  const mong = text.match(/([0-9]{1,2}|หนึ่ง|สอง|สาม|สี่|ห้า|หก|เจ็ด|แปด|เก้า|สิบ(?:เอ็ด)?)\s*โมง(?:\s*(เช้า|เย็น|ค่ำ))?/);
  if (mong) {
    const raw = mong[1] ?? "";
    let hour = THAI_HOUR_WORDS[raw] ?? Number(raw);
    const period = mong[2];
    if (period === "เย็น" || period === "ค่ำ") {
      if (hour < 12) hour += 12;
    } else if (!period && hour >= 1 && hour <= 5 && /เย็น|ค่ำ|night|evening/i.test(text)) {
      hour += 12;
    }
    if (hour === 24) hour = 0;
    if (hour >= 0 && hour <= 23) return { hour, minute: 0 };
  }

  const atHour = lower.match(/\b(?:at\s+)?([01]?\d|2[0-3])\s*(?:o'?clock)?\b/);
  if (atHour && /(?:at\s+\d|o'?clock|โมง|ทุ่ม|am|pm)/i.test(text)) {
    return { hour: Number(atHour[1]), minute: 0 };
  }

  const englishAt = lower.match(/\bat\s+([01]?\d|2[0-3])\b/);
  if (englishAt) return { hour: Number(englishAt[1]), minute: 0 };

  return undefined;
}

function findWeekday(text: string): number | undefined {
  const lower = text.toLowerCase();
  for (const day of WEEKDAYS) {
    if (day.tokens.some((token) => lower.includes(token) || text.includes(token))) return day.dow;
  }
  return undefined;
}

function stripScheduleLanguage(text: string): string {
  return text
    .replace(/^(?:please\s+)?(?:remind me(?:\s+to)?|schedule|set a reminder(?:\s+to)?|เตือนฉัน(?:ให้|ว่า)?|ช่วยเตือน(?:ฉัน)?(?:ให้)?|ตั้งเวลา(?:ให้)?)\s*/iu, "")
    .replace(/\b(?:every|each)\s+(?:morning|evening|night|day|hour|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mon|tue|wed|thu|fri|sat|sun)\b/giu, " ")
    .replace(/(?:ทุกเช้า|ทุกเย็น|ทุกคืน|ทุกวัน|ทุกชั่วโมง|ทุกวันจันทร์|ทุกวันอังคาร|ทุกวันพุธ|ทุกวันพฤหัส(?:บดี)?|ทุกวันศุกร์|ทุกวันเสาร์|ทุกวันอาทิตย์|วันจันทร์|วันอังคาร|วันพุธ|วันพฤหัส(?:บดี)?|วันศุกร์|วันเสาร์|วันอาทิตย์)/gu, " ")
    .replace(/\b(?:tomorrow|today|tonight)\b/giu, " ")
    .replace(/(?:พรุ่งนี้|วันนี้|คืนนี้)/gu, " ")
    .replace(/\bat\s+[0-9]{1,2}(?::[0-9]{2})?\s*(?:a\.?m\.?|p\.?m\.?)?/giu, " ")
    .replace(/[0-9]{1,2}[:.][0-9]{2}/g, " ")
    .replace(/[0-9]{1,2}\s*(?:โมง(?:เช้า|เย็น|ค่ำ)?|ทุ่ม)/gu, " ")
    .replace(/บ่าย\s*[0-9]{1,2}/gu, " ")
    .replace(/\b(?:in)\s+\d+\s+(?:minutes?|hours?|mins?|hrs?)\b/giu, " ")
    .replace(/(?:อีก)\s*\d+\s*(?:นาที|ชั่วโมง)/gu, " ")
    .replace(/\b(?:am|pm)\b/giu, " ")
    .replace(/^(?:to|ให้|ว่า)\s+/iu, "")
    .replace(/\s*(?:ให้|ครับ|ค่ะ|please)\s*$/iu, "")
    .replace(/\s+/g, " ")
    .trim();
}

function looksLikeSchedule(text: string): boolean {
  return /(?:every|each)\s+(?:morning|evening|night|day|hour|weekday|monday|tuesday|wednesday|thursday|friday|saturday|sunday)/i.test(text)
    || /ทุก(?:เช้า|เย็น|คืน|วัน|ชั่วโมง|วันจันทร์|วันอังคาร|วันพุธ|วันพฤหัส|วันศุกร์|วันเสาร์|วันอาทิตย์)/.test(text)
    || /\b(?:remind me|schedule|set a reminder)\b/i.test(text)
    || /(?:เตือนฉัน|ช่วยเตือน|ตั้งเวลา)/.test(text)
    || (/\b(?:tomorrow|today)\b/i.test(text) && /(?:at\s+\d|\d\s*(?:am|pm)|remind)/i.test(text))
    || (/(?:พรุ่งนี้|วันนี้)/.test(text) && /(?:โมง|ทุ่ม|เตือน|\d{1,2}[:.]\d{2})/.test(text))
    || /\bin\s+\d+\s+(?:minutes?|hours?)\b/i.test(text)
    || /อีก\s*\d+\s*(?:นาที|ชั่วโมง)/.test(text);
}

function defaultHourFor(text: string): number {
  if (/morning|เช้า/i.test(text)) return 7;
  if (/evening|night|เย็น|คืน/i.test(text)) return 19;
  return 9;
}

/**
 * Parse Thai or English natural-language schedule requests.
 * Returns undefined when the message is an ordinary task.
 */
export function parseScheduleRequest(
  raw: string,
  options: { now?: Date; timeZone?: string } = {},
): ParsedSchedule | undefined {
  const text = normalize(raw);
  if (!text || text.startsWith("/")) return undefined;
  if (!looksLikeSchedule(text)) return undefined;

  const timeZone = resolveScheduleTimeZone(options.timeZone);
  const now = options.now ?? new Date();
  const clock = parseClock(text);
  const weekday = findWeekday(text);
  const task = stripScheduleLanguage(text) || ( /เตือน|remind/i.test(text) ? "Reminder" : text);

  const relative = text.match(/\bin\s+(\d+)\s+(minutes?|hours?|mins?|hrs?)\b/i)
    ?? text.match(/อีก\s*(\d+)\s*(นาที|ชั่วโมง)/);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = (relative[2] ?? "").toLowerCase();
    const ms = /hour|ชั่วโมง|hr/.test(unit) ? amount * 3_600_000 : amount * 60_000;
    const runAt = new Date(now.getTime() + ms);
    return {
      kind: "once",
      task,
      timeZone,
      runAt: runAt.toISOString(),
      summary: "once at " + runAt.toISOString(),
    };
  }

  const onceDay = /\btomorrow\b|พรุ่งนี้/i.test(text)
    ? 1
    : /\btoday\b|\btonight\b|วันนี้|คืนนี้/i.test(text)
      ? 0
      : undefined;

  if (onceDay !== undefined) {
    const local = zonedParts(now, timeZone);
    const targetDay = addZonedDays(local, onceDay, timeZone);
    const hour = clock?.hour ?? (/tonight|คืนนี้/i.test(text) ? 19 : defaultHourFor(text));
    const minute = clock?.minute ?? 0;
    let runAt = zonedLocalToUtc({
      year: targetDay.year, month: targetDay.month, day: targetDay.day, hour, minute,
    }, timeZone);
    if (onceDay === 0 && runAt.getTime() <= now.getTime()) {
      const tomorrow = addZonedDays(local, 1, timeZone);
      runAt = zonedLocalToUtc({
        year: tomorrow.year, month: tomorrow.month, day: tomorrow.day, hour, minute,
      }, timeZone);
    }
    return {
      kind: "once",
      task,
      timeZone,
      runAt: runAt.toISOString(),
      summary: "once at " + runAt.toISOString(),
    };
  }

  const hour = clock?.hour ?? defaultHourFor(text);
  const minute = clock?.minute ?? 0;
  let cron: string | undefined;
  if (/every hour|ทุกชั่วโมง/i.test(text)) {
    cron = "0 * * * *";
  } else if (weekday !== undefined || /every\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|ทุกวัน(?:จันทร์|อังคาร|พุธ|พฤหัส|ศุกร์|เสาร์|อาทิตย์)/i.test(text)) {
    cron = minute + " " + hour + " * * " + (weekday ?? 1);
  } else if (/every weekday|weekdays/i.test(text)) {
    cron = minute + " " + hour + " * * 1-5";
  } else if (/every\s+(?:morning|evening|night|day)|ทุก(?:เช้า|เย็น|คืน|วัน)/i.test(text) || clock) {
    cron = minute + " " + hour + " * * *";
  }

  if (!cron) return undefined;
  const next = nextCronOccurrence(cron, timeZone, now);
  return {
    kind: "cron",
    task,
    timeZone,
    cron,
    summary: "cron " + cron + " next " + next.toISOString(),
  };
}

export function describeParsedSchedule(parsed: ParsedSchedule): string {
  if (parsed.kind === "once") {
    return "Scheduled once for " + parsed.runAt + " (" + parsed.timeZone + "): " + parsed.task;
  }
  return "Scheduled `" + parsed.cron + "` (" + parsed.timeZone + "): " + parsed.task;
}

export { pad as padScheduleTime };
