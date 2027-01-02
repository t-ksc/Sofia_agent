import type { Observation } from "./types.js";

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
    const content = extractField(preview, "content") ?? extractField(preview, "text") ?? "";
    const title = extractField(preview, "title");
    const url = extractField(preview, "url");
    const snippet = (content || preview)
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 500);
    if (title) facts.push(title);
    if (snippet && !/^UNTRUSTED/i.test(snippet)) facts.push(snippet);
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
  const facts = visibleFacts(input.observations);
  const url = [...input.observations].reverse()
    .map((item) => extractField(item.preview ?? "", "url"))
    .find((value): value is string => Boolean(value));
  const tools = [...new Set(input.observations.map((item) => item.tool))].slice(-8);
  if (facts.length) {
    const body = facts.filter((item) => item !== url).slice(0, 5).join("\n");
    if (thai) {
      return [
        "จากหน้าที่เปิดและข้อมูลที่อ่านได้:",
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
      ? "ทำงานเสร็จแล้ว และแก้ไฟล์: " + input.changedFiles.slice(0, 8).join(", ")
      : "Finished the requested work and changed: " + input.changedFiles.slice(0, 8).join(", ");
  }
  if (tools.length) {
    return thai
      ? "ทำงานตามที่ขอแล้ว แต่ยังไม่พบข้อมูลที่ตอบคำถามได้ชัดเจน สิ่งที่ทำ: " + tools.join(", ")
      : "I finished the requested steps, but did not find a clear answer. Actions: " + tools.join(", ");
  }
  return thai
    ? "ทำงานตามที่ขอแล้ว แต่ไม่พบเนื้อหาเพิ่มเติมให้สรุป"
    : "I finished the requested steps, but there was no additional content to summarize.";
}

export function chooseFinalAnswer(synthesized: string | undefined, fallback: string): string {
  const text = synthesized?.trim() ?? "";
  if (text && !isGenericCompletionSummary(text)) return text.slice(0, 12_000);
  return fallback;
}
