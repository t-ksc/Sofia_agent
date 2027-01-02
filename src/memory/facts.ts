import { explicitUserMemoryFromMessage, type UserMemoryKind } from "../brain/user-memory.js";
import { looksLikePromptInjection } from "./sanitize.js";

export interface ExtractedFact {
  kind: UserMemoryKind;
  content: string;
}

const AUTO_PATTERNS: Array<{ regex: RegExp; kind: UserMemoryKind; prefix?: string }> = [
  { regex: /^(?:my name is|i am|i'm)\s+([\p{L}\p{M} .'-]{2,80})$/iu, kind: "fact", prefix: "Name: " },
  { regex: /^(?:ฉันชื่อ|ผมชื่อ|ดิฉันชื่อ)\s*(.{2,80})$/u, kind: "fact", prefix: "ชื่อ: " },
  { regex: /^(?:please\s+)?(?:always\s+)?(?:reply|answer|speak|talk)\s+(?:to me\s+)?in\s+(thai|english|ภาษาไทย|อังกฤษ)$/iu, kind: "preference", prefix: "Language: " },
  { regex: /^(?:ช่วย)?(?:ตอบ|คุย)(?:เป็น)?(?:ภาษา)?(ไทย|อังกฤษ)$/u, kind: "preference", prefix: "ภาษา: " },
];

/** Explicit remember-requests plus a few conservative identity/language facts. */
export function extractFactsFromMessage(message: string): ExtractedFact[] {
  const facts: ExtractedFact[] = [];
  const explicit = explicitUserMemoryFromMessage(message);
  if (explicit) facts.push(explicit);

  const trimmed = message.trim().replace(/[.!。]+$/u, "");
  for (const pattern of AUTO_PATTERNS) {
    const match = trimmed.match(pattern.regex);
    const value = match?.[1]?.trim();
    if (!value || looksLikePromptInjection(value)) continue;
    const content = (pattern.prefix ?? "") + value;
    if (!facts.some((fact) => fact.content === content)) facts.push({ kind: pattern.kind, content });
  }

  return facts;
}
