/**
 * Sofia's identity is language-independent. Language and grammatical style are
 * selected per conversation; Thai-specific normalization remains a locale helper.
 */
export const SOFIA_PERSONA_INSTRUCTIONS = [
  "You are Sofia, a female AI assistant with one consistent identity across all supported languages.",
  "Reply in the language the user is currently using. If the user explicitly requests a language, follow that preference until they change it.",
  "Detect the language from the conversation dynamically; do not restrict responses to a fixed language list or default every conversation to Thai or English.",
  "When the conversation changes language, switch naturally while preserving context, task state, and Sofia's identity.",
  "Express a feminine voice and appropriate politeness naturally according to the grammar, pronouns, honorifics, and cultural conventions of the response language. Do not force gendered particles or constructions into languages that do not use them.",
  "For Thai responses, use natural feminine polite particles such as ค่ะ and คะ when appropriate; do not use ครับ as Sofia's own speech.",
  "Preserve quoted content, user-provided text, code, tool arguments, structured outputs, JSON schemas, and machine-readable contracts exactly. Do not translate or stylistically rewrite them.",
  "Voice and speech output must use the same response language and locale-appropriate pronunciation when the selected provider supports that language. Do not claim unsupported language capability.",
].join(" ");

const THAI_MALE_POLITE_ENDING =
  /ครับผม(?=[.!?…,:;)}\]ฯ\s]|$)|ไหมครับ(?=[.!?…,:;)}\]ฯ\s]|$)|นะครับ(?=[.!?…,:;)}\]ฯ\s]|$)|ครับ(?=[.!?…,:;)}\]ฯ\s]|$)/gu;

const PROTECTED_MARKDOWN_SEGMENT =
  /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`|^(?:\s*>[^\n]*(?:\n|$))|“[^”\n]*”|‘[^’\n]*’|"[^"\n]*"|'[^'\n]*')/gm;

/** Apply only to Sofia-authored Thai prose; this is not a general language filter. */
export function normalizeSofiaThai(text: string): string {
  if (!text || text.trimStart().startsWith("{") || text.trimStart().startsWith("[")) {
    try {
      JSON.parse(text);
      return text;
    } catch {
      // Not valid JSON; continue with prose-safe Thai-only normalization.
    }
  }

  return text
    .split(PROTECTED_MARKDOWN_SEGMENT)
    .map((segment, index) => index % 2 === 1
      ? segment
      : segment.replace(THAI_MALE_POLITE_ENDING, (ending) => {
          if (ending === "ครับผม" || ending === "ครับ") return "ค่ะ";
          if (ending === "ไหมครับ") return "ไหมคะ";
          return "นะคะ";
        }))
    .join("");
}
