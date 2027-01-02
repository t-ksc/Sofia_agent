import type { MessagingAdapter, InboundMessage, DeliveryReceipt, OutboundMessage } from "./types.js";
import { splitMessage } from "./format.js";

export interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    caption?: string;
    chat: { id: number | string; type: string; title?: string; username?: string };
    from?: { id: number | string; username?: string; first_name?: string };
    photo?: Array<{ file_id: string; file_unique_id?: string; width?: number; height?: number; file_size?: number }>;
    document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    reply_to_message?: {
      message_id?: number;
      photo?: Array<{ file_id: string; file_unique_id?: string; width?: number; height?: number; file_size?: number }>;
      document?: { file_id: string; file_name?: string; mime_type?: string; file_size?: number };
    };
  };
  callback_query?: {
    id: string;
    data?: string;
    from?: { id: number | string; username?: string };
    message?: { message_id: number; chat: { id: number | string } };
  };
}
export interface TelegramTransport {
  start(signal: AbortSignal, onUpdate: (update: TelegramUpdate) => Promise<void>): Promise<void>;
  sendMessage(chatId: string, text: string, replyToMessageId?: string, replyMarkup?: unknown): Promise<{ messageId: string }>;
  sendPhoto?(chatId: string, caption: string, bytes: Uint8Array, filename: string): Promise<{ messageId: string }>;
  downloadFile?(fileId: string): Promise<Uint8Array>;
  answerCallbackQuery?(callbackQueryId: string, text?: string): Promise<void>;
  stop(): Promise<void>;
}

function largestPhoto(photos: Array<{ file_id: string; file_size?: number; width?: number; height?: number }> | undefined) {
  if (!photos?.length) return undefined;
  return [...photos].sort((a, b) => ((b.file_size ?? 0) - (a.file_size ?? 0)) || (((b.width ?? 0) * (b.height ?? 0)) - ((a.width ?? 0) * (a.height ?? 0))))[0];
}

export function telegramMessageAttachments(msg: NonNullable<TelegramUpdate["message"]>): InboundMessage["attachments"] {
  const attachments: InboundMessage["attachments"] = [];
  const photo = largestPhoto(msg.photo);
  if (photo) {
    attachments.push({
      id: photo.file_id,
      filename: "telegram-photo.jpg",
      contentType: "image/jpeg",
      ...(typeof photo.file_size === "number" ? { sizeBytes: photo.file_size } : {}),
    });
  }
  if (msg.document) {
    attachments.push({
      id: msg.document.file_id,
      ...(msg.document.file_name ? { filename: msg.document.file_name } : {}),
      ...(msg.document.mime_type ? { contentType: msg.document.mime_type } : {}),
      ...(typeof msg.document.file_size === "number" ? { sizeBytes: msg.document.file_size } : {}),
    });
  }
  const repliedPhoto = largestPhoto(msg.reply_to_message?.photo);
  if (repliedPhoto) {
    attachments.push({
      id: repliedPhoto.file_id,
      filename: "telegram-reply-photo.jpg",
      contentType: "image/jpeg",
      ...(typeof repliedPhoto.file_size === "number" ? { sizeBytes: repliedPhoto.file_size } : {}),
    });
  }
  if (msg.reply_to_message?.document) {
    const document = msg.reply_to_message.document;
    attachments.push({
      id: document.file_id,
      ...(document.file_name ? { filename: document.file_name } : {}),
      ...(document.mime_type ? { contentType: document.mime_type } : {}),
      ...(typeof document.file_size === "number" ? { sizeBytes: document.file_size } : {}),
    });
  }
  return attachments;
}

export function telegramMessageText(msg: NonNullable<TelegramUpdate["message"]>): string {
  return (msg.text ?? msg.caption ?? "").trim();
}
/** Adapter mapping already-authenticated Telegram updates to the shared gateway contract. */
export function createTelegramAdapter(transport: TelegramTransport): MessagingAdapter {
  let running = false;
  return {
    platform: "telegram",
    async start(signal, onMessage) {
      if (running) return;
      running = true;
      await transport.start(signal, async (update) => {
        const msg = update.message;
        const attachments = msg ? telegramMessageAttachments(msg) : [];
        const text = msg ? telegramMessageText(msg) : "";
        if (!msg || !Number.isSafeInteger(update.update_id) || !Number.isSafeInteger(msg.message_id) ||
            !msg.from || !msg.chat || (!text && attachments.length === 0)) return;
        const channelId = String(msg.chat.id);
        const userId = String(msg.from.id);
        const inbound: InboundMessage = {
          platform: "telegram", messageId: String(msg.message_id),
          identity: { platform: "telegram", userId, channelId, conversationId: channelId,
            ...(msg.from.username ? { displayName: msg.from.username } : {}) },
          text, attachments, receivedAt: msg.date * 1000,
        };
        await onMessage(inbound);
      });
    },
    async send(message: OutboundMessage): Promise<DeliveryReceipt> {
      try {
        let lastId: string | undefined;
        for (const chunk of splitMessage(message.text, 4096)) {
          const sent = await transport.sendMessage(message.conversationId, chunk,
            message.replyToMessageId ?? lastId);
          lastId = sent.messageId;
        }
        return { state: "sent", ...(lastId ? { providerMessageId: lastId } : {}) };
      } catch {
        return { state: "failed", errorCode: "telegram_delivery_failed" };
      }
    },
    async stop() { running = false; await transport.stop(); },
  };
}
