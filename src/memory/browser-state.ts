import type { Observation } from "../brain/types.js";
import { clipMemoryText } from "./sanitize.js";

export interface ConversationBrowserState {
  url: string;
  title: string;
  updatedAt: string;
}

function extractJsonField(text: string, field: string): string | undefined {
  const pattern = new RegExp('"' + field + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"');
  const match = text.match(pattern);
  if (!match?.[1]) return undefined;
  try {
    return JSON.parse('"' + match[1] + '"') as string;
  } catch {
    return match[1];
  }
}

function extractBareUrl(text: string): string | undefined {
  const match = text.match(/https?:\/\/[^\s"'<>]+/i);
  return match?.[0]?.replace(/[),.;]+$/, "");
}

/** Recover the last browser page from Brain observations without touching the live browser runtime. */
export function browserStateFromObservations(
  observations: readonly Observation[] | undefined,
  now = new Date().toISOString(),
): ConversationBrowserState | undefined {
  if (!observations?.length) return undefined;
  for (let index = observations.length - 1; index >= 0; index -= 1) {
    const observation = observations[index];
    if (!observation?.tool.startsWith("browser.")) continue;
    const preview = observation.preview ?? "";
    const url = extractJsonField(preview, "url") ?? extractBareUrl(preview);
    if (!url) continue;
    const title = extractJsonField(preview, "title") ?? "";
    return {
      url: clipMemoryText(url, 500),
      title: clipMemoryText(title, 200),
      updatedAt: now,
    };
  }
  return undefined;
}

export function toolSummariesFromObservations(
  observations: readonly Observation[] | undefined,
  limit = 6,
): string[] {
  if (!observations?.length) return [];
  return observations.slice(-limit).map((observation) => {
    const preview = clipMemoryText(observation.preview ?? "", 240);
    return (observation.ok ? "ok" : "failed") + " " + observation.tool + (preview ? ": " + preview : "");
  });
}
