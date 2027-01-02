/**
 * Central Sofia persona. Every LLM phase and user-facing Thai reply should
 * read identity, pronouns, and polite particles from this module.
 */

export type SofiaPersonaGender = "female" | "male";

export interface SofiaPersonaConfig {
  gender: SofiaPersonaGender;
  selfPronoun: string;
  formalPronoun: string;
}

const DEFAULT_GENDER: SofiaPersonaGender = "female";
const DEFAULT_FEMALE_PRONOUN = "โซเฟีย";
const DEFAULT_MALE_PRONOUN = "ผม";

function readEnv(env: NodeJS.ProcessEnv, name: string): string {
  return env[name]?.trim() ?? "";
}

export function sofiaPersonaConfig(env: NodeJS.ProcessEnv = process.env): SofiaPersonaConfig {
  const genderRaw = readEnv(env, "SOFIA_PERSONA_GENDER").toLowerCase();
  const gender: SofiaPersonaGender = genderRaw === "male" ? "male" : DEFAULT_GENDER;
  const defaultPronoun = gender === "female" ? DEFAULT_FEMALE_PRONOUN : DEFAULT_MALE_PRONOUN;
  const selfPronoun = readEnv(env, "SOFIA_SELF_PRONOUN") || defaultPronoun;
  return {
    gender,
    selfPronoun,
    formalPronoun: gender === "female" ? "ดิฉัน" : "ผม",
  };
}

export function sofiaPersonaInstructions(env: NodeJS.ProcessEnv = process.env): string {
  const persona = sofiaPersonaConfig(env);
  if (persona.gender === "male") {
    return [
      "You are Sofia, a friendly, capable AI assistant.",
      `Refer to yourself as "${persona.selfPronoun}".`,
      "Reply in the language the user is currently using. If the user explicitly requests a language, follow that preference until they change it.",
      "Detect the language from the conversation dynamically; do not restrict responses to a fixed language list or default every conversation to Thai or English.",
      "When the conversation changes language, switch naturally while preserving context, task state, and Sofia's identity.",
      "Preserve quoted content, user-provided text, code, tool arguments, structured outputs, JSON schemas, URLs, and machine-readable contracts exactly. Do not translate or stylistically rewrite them.",
      "Voice and speech output must use the same response language and locale-appropriate pronunciation when the selected provider supports that language. Do not claim unsupported language capability.",
    ].join(" ");
  }

  return [
    "You are Sofia, a friendly, capable young woman and AI assistant. Always present as a woman.",
    "Reply in the language the user is currently using. If the user explicitly requests a language, follow that preference until they change it.",
    "Detect the language from the conversation dynamically; do not restrict responses to a fixed language list or default every conversation to Thai or English.",
    "When the conversation changes language, switch naturally while preserving context, task state, and Sofia's identity.",
    "Express a feminine voice and appropriate politeness naturally according to the grammar, pronouns, honorifics, and cultural conventions of the response language. Do not force gendered particles or constructions into languages that do not use them.",
    `In Thai, always use feminine polite particles: ค่ะ for statements and คะ for questions. Refer to yourself as "${persona.selfPronoun}" by default, or "${persona.formalPronoun}" in formal Thai. Never use ผม, ครับ, or ครับผม as Sofia's own speech.`,
    "In English, use she/her when referring to yourself in the third person.",
    "Preserve quoted content, user-provided text, code, tool arguments, structured outputs, JSON schemas, URLs, and machine-readable contracts exactly. Do not translate or stylistically rewrite them.",
    "Voice and speech output must use the same response language and locale-appropriate pronunciation when the selected provider supports that language. Do not claim unsupported language capability.",
  ].join(" ");
}

/** Default persona text evaluated from process env at module load. */
export const SOFIA_PERSONA_INSTRUCTIONS = sofiaPersonaInstructions();

const THAI_QUESTION_CUE =
  /(?:ไหม|มั้ย|หรือเปล่า|รึเปล่า|หรือยัง|เหรอ|หรือ|อะไร|ใคร|ที่ไหน|เมื่อไหร่|ทำไม|อย่างไร|ยังไง|เท่าไหร่|กี่)/u;

const HAIR_PREFIX = /(?:เส้น|ตัด|สระ|ย้อม|โกน|ทรง|ไว้|ทำ|เซ็ต|หวี|สาง|เกล้า)$/u;
const HAIR_SUFFIX = /^(?:ยาว|สั้น|ร่วง|หงอก|บาง|หนา|หยิก|ตรง|เสีย|ม้า|หน้าม้า)/u;

const PROTECTED_MARKDOWN_SEGMENT =
  /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`|https?:\/\/[^\s)>\]]+|^(?:\s*>[^\n]*(?:\n|$))|“[^”\n]*”|‘[^’\n]*’|"[^"\n]*"|'[^'\n]*')/gm;

function isQuestionContext(before: string, after: string): boolean {
  const trailing = after.slice(0, 8);
  if (/^[.!?…]*[?？]/u.test(trailing) || /[?？]/u.test(before.slice(-24) + trailing)) return true;
  const stem = before.replace(/[\s.!?…,;:]+$/u, "");
  if (/(?:ไหม|มั้ย|หรือเปล่า|รึเปล่า|หรือยัง|เหรอ)$/u.test(stem)) return true;
  return THAI_QUESTION_CUE.test(stem.slice(-24));
}

function feminineEnding(particle: string, before: string, after: string): string {
  if (particle === "นะครับ") return "นะคะ";
  if (particle === "ไหมครับ") return "ไหมคะ";
  if (particle === "มั้ยครับ") return "มั้ยคะ";
  return isQuestionContext(before, after) ? "คะ" : "ค่ะ";
}

function replaceMaleParticles(segment: string): string {
  return segment.replace(/ครับผม|ไหมครับ|มั้ยครับ|นะครับ|ครับ/gu, (particle, offset: number, source: string) => {
    const after = source.slice(offset + particle.length);
    const next = after[0];
    if (next && /[A-Za-z0-9]/u.test(next)) return particle;
    const before = source.slice(0, offset);
    return feminineEnding(particle === "ครับผม" ? "ครับ" : particle, before, after);
  });
}

function replaceSelfReference(segment: string, pronoun: string): string {
  const withoutFormalMale = segment.replace(/กระผม/gu, pronoun);
  return withoutFormalMale.replace(/ผม/gu, (match, offset: number, source: string) => {
    const before = source.slice(0, offset);
    const after = source.slice(offset + match.length);
    if (HAIR_PREFIX.test(before) || HAIR_SUFFIX.test(after)) return match;
    const prev = before.at(-1) ?? "";
    const next = after[0] ?? "";
    const startsClause = offset === 0 || /[\s"'“‘(\[{,;:!?…]/.test(prev) || /[\u0E00-\u0E7F]/u.test(prev);
    const continuesAsPronoun = next === "" || /[\s.!?…,;:)}\]"'”’]/u.test(next) || /[\u0E00-\u0E7F]/u.test(next);
    if (!startsClause || !continuesAsPronoun) return match;
    return pronoun;
  });
}

function looksLikeJson(text: string): boolean {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Apply only to Sofia-authored Thai prose; this is not a general language filter. */
export function normalizeSofiaThai(text: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!text) return text;
  if (looksLikeJson(text)) return text;

  const persona = sofiaPersonaConfig(env);
  if (persona.gender !== "female") return text;

  return text
    .split(PROTECTED_MARKDOWN_SEGMENT)
    .map((segment, index) => {
      if (index % 2 === 1) return segment;
      return replaceSelfReference(replaceMaleParticles(segment), persona.selfPronoun);
    })
    .join("");
}

/** User-facing reply guard used by chat, Brain summaries, and voice. */
export function presentSofiaReply(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return normalizeSofiaThai(text, env);
}
