import { createHash } from "node:crypto";
import type { ParsedMonitor } from "./parse-monitor.js";

export interface MonitorObservation {
  conditionMet: boolean;
  observation: string;
  value: number | null;
  hash: string;
}

export interface MonitorNotifyState {
  lastHash?: string;
  lastConditionMet?: boolean;
  lastNotifiedHash?: string;
}

function hashObservation(observation: string): string {
  return createHash("sha256").update(observation).digest("hex").slice(0, 16);
}

function extractJson(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function firstNumber(text: string): number | null {
  const match = text.replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const value = Number(match[0]);
  return Number.isFinite(value) ? value : null;
}

export function readMonitorObservation(
  monitor: Pick<ParsedMonitor, "kind" | "threshold" | "comparator">,
  resultText: string,
): MonitorObservation {
  const json = extractJson(resultText);
  const observation = typeof json?.observation === "string" && json.observation.trim()
    ? json.observation.trim()
    : resultText.trim().slice(0, 2_000);
  const value = typeof json?.value === "number" && Number.isFinite(json.value)
    ? json.value
    : firstNumber(observation);
  let conditionMet = json?.conditionMet === true;
  if (monitor.kind === "threshold" && monitor.threshold !== undefined && value !== null) {
    conditionMet = monitor.comparator === "gt" || monitor.comparator === "gte"
      ? (monitor.comparator === "gte" ? value >= monitor.threshold : value > monitor.threshold)
      : (monitor.comparator === "lte" ? value <= monitor.threshold : value < monitor.threshold);
  } else if (monitor.kind === "condition" && json?.conditionMet === undefined) {
    conditionMet = /\b(true|yes|met|ใช่|จริง)\b/i.test(observation);
  } else if (monitor.kind === "change") {
    conditionMet = false;
  }
  return { conditionMet, observation, value, hash: hashObservation(observation) };
}

/** Notify only on a newly met condition or a real state change; suppress repeats. */
export function shouldNotifyMonitor(
  monitor: Pick<ParsedMonitor, "kind">,
  observation: MonitorObservation,
  previous: MonitorNotifyState,
): boolean {
  if (monitor.kind === "change") {
    if (!previous.lastHash) return false;
    if (previous.lastHash === observation.hash) return false;
    return previous.lastNotifiedHash !== observation.hash;
  }
  if (!observation.conditionMet) return false;
  if (previous.lastConditionMet === true && previous.lastNotifiedHash === observation.hash) return false;
  if (previous.lastConditionMet === true && previous.lastHash === observation.hash) return false;
  return true;
}
