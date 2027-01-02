export type DiscordVoiceCommand = "join" | "leave";

const JOIN_PHRASES = new Set([
  "/join",
  "เข้าห้องเสียง",
  "มาคุยในห้องเสียง",
  "join voice",
  "join the voice channel",
]);

const LEAVE_PHRASES = new Set([
  "/leave",
  "ออกจากห้องเสียง",
  "leave voice",
  "leave the voice channel",
]);

function normalizeVoiceCommandText(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  const mentionless = trimmed.replace(/^\/(join|leave)@\S+/i, "/$1");
  return mentionless.toLowerCase();
}

/** Parse Discord voice join/leave commands, including Thai phrases. */
export function parseDiscordVoiceCommand(text: string): DiscordVoiceCommand | undefined {
  const normalized = normalizeVoiceCommandText(text);
  if (!normalized) return undefined;
  if (JOIN_PHRASES.has(normalized) || JOIN_PHRASES.has(text.trim())) return "join";
  if (LEAVE_PHRASES.has(normalized) || LEAVE_PHRASES.has(text.trim())) return "leave";
  const first = normalized.split(" ", 1)[0] ?? "";
  if (first === "/join") return "join";
  if (first === "/leave") return "leave";
  return undefined;
}

export function isDiscordVoiceCommand(text: string): boolean {
  return parseDiscordVoiceCommand(text) !== undefined;
}
