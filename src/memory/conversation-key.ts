import { createHash } from "node:crypto";

export interface ConversationIdentity {
  platform: string;
  userId: string;
  channelId: string;
  conversationId?: string;
  guildId?: string;
  threadId?: string;
  tenantId?: string;
}

function requirePart(value: string | undefined, label: string): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || trimmed.length > 512) throw new Error("Invalid conversation " + label + ".");
  return trimmed;
}

/**
 * Isolation key: platform + tenant + user + guild/chat + channel/thread.
 * Length prefixes prevent separator collisions across identities.
 */
export function conversationMemoryKey(identity: ConversationIdentity): string {
  const platform = requirePart(identity.platform, "platform");
  const userId = requirePart(identity.userId, "user");
  const channelId = requirePart(identity.channelId, "channel");
  const conversationId = requirePart(identity.conversationId ?? channelId, "conversation");
  const guildId = (identity.guildId?.trim() || conversationId).slice(0, 512);
  const threadId = (identity.threadId?.trim() || "").slice(0, 512);
  const tenantId = (identity.tenantId?.trim() || platform + ":" + userId).slice(0, 512);
  const parts = [platform, tenantId, userId, guildId, channelId, conversationId, threadId];
  return parts.map((part) => `${part.length}:${part}`).join("|");
}

export function apiConversationMemoryKey(ownerKeyId: string, sessionId: string): string {
  return conversationMemoryKey({
    platform: "api",
    tenantId: ownerKeyId,
    userId: ownerKeyId,
    channelId: sessionId,
    conversationId: sessionId,
  });
}

/** Matches the chat-adapter session hash so Telegram /forget clears the API transcript. */
export function chatConversationSessionId(platform: string, senderId: string, conversationId: string): string {
  return "chat_" + createHash("sha256")
    .update(JSON.stringify([platform, senderId, conversationId]))
    .digest("hex");
}
