import { isDiscordVoiceCommand } from "../../voice/commands.js";

export type DiscordAccessDenial = "user_not_allowed" | "channel_not_allowed";

export interface DiscordAccessInput {
  userId: string;
  channelId: string;
  guildId?: string;
  content?: string;
  allowedUserIds: ReadonlySet<string>;
  allowedChannelIds: ReadonlySet<string>;
  activeVoiceChannelIds?: ReadonlySet<string>;
}

/**
 * User allowlist stays strict. Channel allowlist is relaxed only for voice
 * commands in a guild, and for the text chat of a voice channel Sofia has joined.
 */
export function discordAccessDenial(input: DiscordAccessInput): DiscordAccessDenial | undefined {
  if (!input.allowedUserIds.has(input.userId)) return "user_not_allowed";
  if (input.allowedChannelIds.has(input.channelId)) return undefined;
  if (input.activeVoiceChannelIds?.has(input.channelId)) return undefined;
  if (input.guildId && isDiscordVoiceCommand(input.content ?? "")) return undefined;
  return "channel_not_allowed";
}

export function discordAccessDenialThai(reason: DiscordAccessDenial): string {
  return reason === "user_not_allowed"
    ? "บัญชีนี้ยังใช้โซเฟียไม่ได้ค่ะ"
    : "ห้องนี้ยังไม่อยู่ในรายการที่อนุญาตค่ะ";
}

export function logDiscordAccessDenied(reason: DiscordAccessDenial): void {
  console.log("discord.access.denied " + JSON.stringify({ reason }));
}
