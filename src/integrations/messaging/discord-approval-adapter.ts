import type { ChatApprovalAdapter, ChatApprovalPrompt, ChatImageDelivery } from "./chat-approval.js";
import type { DiscordOutboundPayload } from "./discord-multipart.js";

export interface DiscordApprovalTransport {
  sendPayload?(channelId: string, payload: DiscordOutboundPayload): Promise<{ messageId: string }>;
  sendMessage(channelId: string, text: string): Promise<{ messageId: string }>;
}

export function createDiscordApprovalAdapter(transport: DiscordApprovalTransport): ChatApprovalAdapter {
  return {
    platform: "discord",
    supportsButtons: true,
    async sendApprovalPrompt(prompt: ChatApprovalPrompt) {
      const components = prompt.buttons.length
        ? [{
            type: 1,
            components: prompt.buttons.map((button) => ({
              type: 2,
              style: button.decision === "approve" ? 3 : 4,
              label: button.label,
              custom_id: button.id,
            })),
          }]
        : undefined;
      if (transport.sendPayload) {
        await transport.sendPayload(prompt.target.channelId, {
          content: prompt.text,
          ...(components ? { components } : {}),
        });
        return;
      }
      await transport.sendMessage(prompt.target.channelId, prompt.text);
    },
    async sendImage(delivery: ChatImageDelivery) {
      if (!transport.sendPayload) throw new Error("Discord transport cannot upload images.");
      await transport.sendPayload(delivery.target.channelId, {
        content: delivery.caption,
        files: [{ filename: delivery.filename, contentType: delivery.contentType, bytes: delivery.bytes }],
      });
    },
  };
}
