export const DEFAULT_SCHEDULE_TIMEZONE = "Asia/Bangkok";

export interface ZonedDateTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export function resolveScheduleTimeZone(value?: string): string {
  const timeZone = value?.trim() || process.env.SOFIA_SCHEDULE_TIMEZONE?.trim() || DEFAULT_SCHEDULE_TIMEZONE;
  new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
  return timeZone;
}

export function zonedParts(date: Date, timeZone: string): ZonedDateTime {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });
  const parts = formatter.formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  const weekday = WEEKDAYS.indexOf(get("weekday") as (typeof WEEKDAYS)[number]);
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    hour: Number(get("hour")),
    minute: Number(get("minute")),
    weekday: weekday >= 0 ? weekday : 0,
  };
}

/** Convert a civil local time in `timeZone` to a UTC Date. */
export function zonedLocalToUtc(
  local: { year: number; month: number; day: number; hour: number; minute: number },
  timeZone: string,
): Date {
  const desired = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, 0);
  let instant = desired;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const observed = zonedParts(new Date(instant), timeZone);
    const observedUtc = Date.UTC(observed.year, observed.month - 1, observed.day, observed.hour, observed.minute, 0);
    const delta = desired - observedUtc;
    if (delta === 0) return new Date(instant);
    instant += delta;
  }
  return new Date(instant);
}

export function addZonedDays(local: ZonedDateTime, days: number, timeZone: string): ZonedDateTime {
  const utc = zonedLocalToUtc({ ...local, hour: 12, minute: 0 }, timeZone);
  return zonedParts(new Date(utc.getTime() + days * 86_400_000), timeZone);
}

export function formatZoned(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).format(date);
}
