import type { ChatApprovalAdapter, ChatApprovalPrompt, ChatImageDelivery } from "./chat-approval.js";

export interface TelegramApprovalTransport {
  sendMessage(chatId: string, text: string, replyToMessageId?: string, replyMarkup?: unknown): Promise<{ messageId: string }>;
  sendPhoto?(chatId: string, caption: string, bytes: Uint8Array, filename: string): Promise<{ messageId: string }>;
  answerCallbackQuery?(callbackQueryId: string, text?: string): Promise<void>;
}

export function createTelegramApprovalAdapter(transport: TelegramApprovalTransport): ChatApprovalAdapter {
  return {
    platform: "telegram",
    supportsButtons: true,
    async sendApprovalPrompt(prompt: ChatApprovalPrompt) {
      const replyMarkup = prompt.buttons.length
        ? {
            inline_keyboard: [[
              ...prompt.buttons.map((button) => ({ text: button.label, callback_data: button.id })),
            ]],
          }
        : undefined;
      await transport.sendMessage(prompt.target.channelId, prompt.text, undefined, replyMarkup);
    },
    async sendImage(delivery: ChatImageDelivery) {
      if (!transport.sendPhoto) throw new Error("Telegram transport cannot upload images.");
      await transport.sendPhoto(delivery.target.channelId, delivery.caption, delivery.bytes, delivery.filename);
    },
  };
}
