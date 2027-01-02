import { containsPromptInjection, redactSecrets } from "../security/guard.js";

const GENERIC_SUMMARIES = new Set([
  "task completed.",
  "task completed and all acceptance criteria passed.",
  "sofia completed the task.",
]);

export function redactMemoryText(value: string): string {
  return String(redactSecrets(value))
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]")
    .replace(/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g, "[REDACTED]");
}

export function clipMemoryText(value: string, maxChars: number): string {
  const redacted = redactMemoryText(value).replace(/\u0000/g, "").trim();
  if (redacted.length <= maxChars) return redacted;
  return redacted.slice(0, Math.max(0, maxChars - 1)) + "…";
}

export function isGenericCompletionSummary(value: string): boolean {
  return GENERIC_SUMMARIES.has(value.trim().toLowerCase());
}

export function looksLikePromptInjection(value: string): boolean {
  return containsPromptInjection(value);
}

export function estimateTokens(value: string): number {
  return Math.ceil(value.length / 4);
}
