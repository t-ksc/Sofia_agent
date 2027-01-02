import type { Observation } from "./types.js";
import { isBlockedObservationPreview } from "../browser/challenge.js";
import { allBlockedAnswer } from "../browser/search-fallback.js";
import {
  fallbackChangedFilesThai,
  fallbackFactsIntroThai,
  fallbackNoClearAnswerThai,
  fallbackNoContentThai,
} from "../persona/i18n.js";
import { presentSofiaReply } from "../persona/sofia-persona.js";

const GENERIC_SUMMARY = /^task completed(?: and all acceptance criteria passed)?\.?$/i;

export function isGenericCompletionSummary(value: string | undefined): boolean {
  return GENERIC_SUMMARY.test((value ?? "").trim());
}

export function prefersThai(task: string): boolean {
  return /[\u0E00-\u0E7F]/u.test(task);
}

function extractField(text: string, field: string): string | undefined {
  const json = text.match(new RegExp('"' + field + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"'));
  if (json?.[1]) {
    try { return JSON.parse('"' + json[1] + '"') as string; } catch { return json[1]; }
  }
  return undefined;
}

function visibleFacts(observations: readonly Observation[]): string[] {
  const facts: string[] = [];
  for (const observation of observations) {
    const preview = observation.preview ?? "";
    if (isBlockedObservationPreview(preview)) continue;
    const content = extractField(preview, "content") ?? extractField(preview, "text") ?? "";
    const title = extractField(preview, "title");
    const url = extractField(preview, "url");
    const snippet = (content || preview)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);
    if (title) facts.push(title);
    if (snippet && !/^UNTRUSTED/i.test(snippet) && snippet !== ">>" && snippet.length > 2) facts.push(snippet);
    if (url) facts.push(url);
  }
  return [...new Set(facts)].slice(0, 8);
}

/** Deterministic fallback when the model cannot synthesize an answer. */
export function fallbackAnswerFromObservations(input: {
  task: string;
  observations: readonly Observation[];
  changedFiles?: readonly string[];
}): string {
  const thai = prefersThai(input.task);
  const usable = input.observations.filter((item) => !isBlockedObservationPreview(item.preview ?? ""));
  const blocked = input.observations.filter((item) => isBlockedObservationPreview(item.preview ?? ""));
  const facts = visibleFacts(usable);
  const url = [...usable].reverse()
    .map((item) => extractField(item.preview ?? "", "url"))
    .find((value): value is string => Boolean(value) && !/\/sorry|consent\.google|challenge/i.test(value ?? ""));
  const tools = [...new Set(input.observations.map((item) => item.tool))].slice(-8);
  if (!facts.length && blocked.length) {
    const tried = blocked
      .map((item) => extractField(item.preview ?? "", "url") ?? item.preview.slice(0, 80))
      .filter(Boolean);
    return allBlockedAnswer(input.task, tried);
  }
  if (facts.length) {
    const body = facts.filter((item) => item !== url).slice(0, 5).join("\n");
    if (thai) {
      return [
        fallbackFactsIntroThai(),
        body,
        url ? "แหล่งที่มา: " + url : "",
      ].filter(Boolean).join("\n");
    }
    return [
      "Here is what I found:",
      body,
      url ? "Source: " + url : "",
    ].filter(Boolean).join("\n");
  }
  if (input.changedFiles?.length) {
    return thai
      ? fallbackChangedFilesThai(input.changedFiles.slice(0, 8).join(", "))
      : "Finished the requested work and changed: " + input.changedFiles.slice(0, 8).join(", ");
  }
  if (tools.length) {
    return thai
      ? fallbackNoClearAnswerThai(tools.join(", "))
      : "I finished the requested steps, but did not find a clear answer. Actions: " + tools.join(", ");
  }
  return thai
    ? fallbackNoContentThai()
    : "I finished the requested steps, but there was no additional content to summarize.";
}

export function chooseFinalAnswer(synthesized: string | undefined, fallback: string): string {
  const text = synthesized?.trim() ?? "";
  if (text && !isGenericCompletionSummary(text) && !isBlockedObservationPreview(text) && !/google\.com\/sorry|unusual traffic|just a moment/i.test(text)) {
    return presentSofiaReply(text).slice(0, 12_000);
  }
  return fallback;
}
