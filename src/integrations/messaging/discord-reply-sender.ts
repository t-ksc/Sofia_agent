import type { DiscordChatSender } from "./discord-shared-chat-handler.js";

export interface DiscordPendingInteractionOwner {
  hasPendingInteraction(interactionId: string): boolean;
}

/** Route deferred interaction replies to the transport that acknowledged the command. */
export function createDiscordReplySender(
  primary: DiscordChatSender,
  interactionOwner?: DiscordChatSender & DiscordPendingInteractionOwner,
): DiscordChatSender {
  return {
    async sendMessage(channelId, text, replyToMessageId, interactionId) {
      if (interactionId && interactionOwner?.hasPendingInteraction(interactionId)) {
        return interactionOwner.sendMessage(channelId, text, replyToMessageId, interactionId);
      }
      return primary.sendMessage(channelId, text, replyToMessageId, interactionId);
    },
    async sendPayload(channelId, payload, replyToMessageId, interactionId) {
      if (interactionId && interactionOwner?.hasPendingInteraction(interactionId) && interactionOwner.sendPayload) {
        return interactionOwner.sendPayload(channelId, payload, replyToMessageId, interactionId);
      }
      if (primary.sendPayload) {
        return primary.sendPayload(channelId, payload, replyToMessageId, interactionId);
      }
      return primary.sendMessage(channelId, payload.content, replyToMessageId, interactionId);
    },
  };
}
