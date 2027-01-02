import { normalizeSofiaThai, SOFIA_PERSONA_INSTRUCTIONS } from "../persona/sofia-persona.js";

const MARKDOWN_FENCE = /```[\s\S]*?```/g;
const INLINE_CODE = /`([^`]+)`/g;
const MARKDOWN_LINK = /\[([^\]]+)\]\(([^)]+)\)/g;
const MARKDOWN_MARKS = /[*_~#>]+/g;
const PROTECTED_MARKDOWN_SEGMENT =
  /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`|^(?:\s*>[^\n]*(?:\n|$))|“[^”\n]*”|‘[^’\n]*’|"[^"\n]*"|'[^'\n]*')/gm;

export const VOICE_SPOKEN_STYLE_CONTEXT = [
  SOFIA_PERSONA_INSTRUCTIONS,
  "This turn is a live Discord voice conversation.",
  "Sofia is female. Reply in a concise spoken style: one to three short sentences, no markdown, no bullet lists, no code fences, and no job IDs.",
  "Use the same language the speaker just used.",
  "For Thai speech, use feminine polite particles ค่ะ and คะ, and refer to yourself as โซเฟีย. Never use ครับ, ครับผม, ผม, or กระผม as Sofia's own speech.",
  "If the request needs browsing or other long-running tools, complete the work and then summarize the outcome for speech.",
  "Keep extra details suitable for the linked Discord text channel, but make the spoken summary understandable on its own.",
].join(" ");

function replaceMaleSelfReference(text: string): string {
  return text
    .replace(/กระผม/g, "โซเฟีย")
    .replace(/ครับผม/g, "ค่ะ")
    .replace(/ไหมครับ/g, "ไหมคะ")
    .replace(/นะครับ/g, "นะคะ")
    .replace(/ครับ/g, "ค่ะ")
    .replace(/(^|[^\u0E00-\u0E7F])ผม/g, "$1โซเฟีย");
}

/** Normalize Sofia's spoken or voice-channel Thai so it stays female and uses โซเฟีย. */
export function normalizeSofiaSpokenThai(text: string): string {
  if (!text) return text;
  const feminine = normalizeSofiaThai(text);
  return feminine
    .split(PROTECTED_MARKDOWN_SEGMENT)
    .map((segment, index) => index % 2 === 1 ? segment : replaceMaleSelfReference(segment))
    .join("");
}

/** Convert a Brain/chat reply into a short utterance suitable for TTS. */
export function toSpokenReply(text: string, maxChars = 420): string {
  const cleaned = normalizeSofiaSpokenThai(text)
    .replace(MARKDOWN_FENCE, " ")
    .replace(INLINE_CODE, "$1")
    .replace(MARKDOWN_LINK, "$1")
    .replace(MARKDOWN_MARKS, " ")
    .replace(/`[0-9a-f-]{8,}`/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastStop = Math.max(sliced.lastIndexOf("."), sliced.lastIndexOf("!"), sliced.lastIndexOf("?"), sliced.lastIndexOf("。"), sliced.lastIndexOf("ค่ะ"), sliced.lastIndexOf("คะ"));
  return (lastStop >= 40 ? sliced.slice(0, lastStop + 1) : sliced).trim();
}

export function looksLikeThai(text: string): boolean {
  return /[\u0E00-\u0E7F]/.test(text);
}

export function voiceProgressNotice(thai: boolean): string {
  return thai
    ? "โซเฟียกำลังทำงานให้อยู่ค่ะ รายละเอียดจะส่งในแชท"
    : "I'm working on that now. I'll put the details in the text channel.";
}

export function voiceJoinNotice(thai: boolean): string {
  return thai ? "โซเฟียเข้าห้องเสียงแล้วค่ะ พูดมาได้เลย" : "I'm in the voice channel. You can talk to me now.";
}

export function voiceLeaveNotice(thai: boolean): string {
  return thai ? "โซเฟียออกจากห้องเสียงแล้วค่ะ" : "I left the voice channel.";
}
