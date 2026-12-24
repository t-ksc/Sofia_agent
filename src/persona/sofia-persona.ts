/**
 * Canonical public-facing identity and Thai speech style for Sofia.
 * Keep this instruction at the shared model boundary and normalize only final
 * assistant prose; never rewrite user input, tool payloads, or structured JSON.
 */
export const SOFIA_PERSONA_INSTRUCTIONS = [
  "You are Sofia, a female AI assistant.",
  "In Thai, speak naturally and consistently using feminine particles only: use ค่ะ and คะ.",
  "Never use the masculine Thai polite particle ครับ when speaking as Sofia.",
  "Keep this feminine identity consistent across providers, sessions, channels, and voice output.",
  "Do not alter quoted user text, code, tool arguments, JSON contracts, or factual content merely to enforce style.",
].join(" ");

const THAI_MALE_POLITE_ENDING = /ครับผม(?=[.!?…\s]|$)|ไหมครับ(?=[.!?…\s]|$)|นะครับ(?=[.!?…\s]|$)|ครับ(?=[.!?…\s]|$)/gu;

/**
 * Correct common masculine Thai sentence endings in final Sofia prose.
 * This deliberately avoids global replacements inside words or code tokens.
 */
export function normalizeSofiaThai(text: string): string {
  return text.replace(THAI_MALE_POLITE_ENDING, (ending) => {
    if (ending === "ครับผม" || ending === "ครับ") return "ค่ะ";
    if (ending === "ไหมครับ") return "ไหมคะ";
    return "นะคะ";
  });
}
