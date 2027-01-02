import type { MessagingAttachment } from "../integrations/messaging/types.js";
import { discordAttachmentHostAllowed } from "./ingest.js";

interface DiscordAttachmentLike {
  id?: unknown;
  filename?: unknown;
  content_type?: unknown;
  size?: unknown;
  url?: unknown;
  proxy_url?: unknown;
}

interface DiscordEmbedLike {
  type?: unknown;
  url?: unknown;
  thumbnail?: { url?: unknown; proxy_url?: unknown };
  image?: { url?: unknown; proxy_url?: unknown };
}

function asAttachment(item: DiscordAttachmentLike, fallbackId: string): MessagingAttachment | undefined {
  const urlCandidate = [item.url, item.proxy_url].find((value) => typeof value === "string" && discordAttachmentHostAllowed(value));
  if (typeof urlCandidate !== "string") return undefined;
  const id = typeof item.id === "string" && item.id ? item.id : fallbackId;
  return {
    id,
    url: urlCandidate,
    ...(typeof item.filename === "string" ? { filename: item.filename.slice(0, 255) } : {}),
    ...(typeof item.content_type === "string" ? { contentType: item.content_type.slice(0, 128) } : {}),
    ...(typeof item.size === "number" && Number.isFinite(item.size) ? { sizeBytes: item.size } : {}),
  };
}

function embedAttachments(embeds: unknown, prefix: string): MessagingAttachment[] {
  if (!Array.isArray(embeds)) return [];
  const attachments: MessagingAttachment[] = [];
  embeds.slice(0, 10).forEach((embed, index) => {
    if (!embed || typeof embed !== "object") return;
    const value = embed as DiscordEmbedLike;
    const urls = [value.image?.url, value.image?.proxy_url, value.thumbnail?.url, value.thumbnail?.proxy_url, value.type === "image" ? value.url : undefined];
    for (const url of urls) {
      if (typeof url !== "string" || !discordAttachmentHostAllowed(url)) continue;
      attachments.push({
        id: prefix + "-embed-" + index,
        url,
        filename: "embed-" + index + ".png",
      });
      break;
    }
  });
  return attachments;
}

export function collectDiscordMessageAttachments(data: {
  id?: unknown;
  attachments?: unknown;
  embeds?: unknown;
  referenced_message?: unknown;
}): MessagingAttachment[] {
  const collected: MessagingAttachment[] = [];
  const pushAll = (items: MessagingAttachment[]) => {
    for (const item of items) {
      if (collected.length >= 10) return;
      if (item.url && collected.some((existing) => existing.url === item.url)) continue;
      collected.push(item);
    }
  };
  if (Array.isArray(data.attachments)) {
    pushAll(data.attachments.slice(0, 10).flatMap((item, index) => {
      if (!item || typeof item !== "object") return [];
      const mapped = asAttachment(item as DiscordAttachmentLike, "att-" + index);
      return mapped ? [mapped] : [];
    }));
  }
  pushAll(embedAttachments(data.embeds, String(data.id ?? "msg")));
  if (data.referenced_message && typeof data.referenced_message === "object") {
    const referenced = data.referenced_message as { id?: unknown; attachments?: unknown; embeds?: unknown };
    if (Array.isArray(referenced.attachments)) {
      pushAll(referenced.attachments.slice(0, 10).flatMap((item, index) => {
        if (!item || typeof item !== "object") return [];
        const mapped = asAttachment(item as DiscordAttachmentLike, "reply-" + index);
        return mapped ? [mapped] : [];
      }));
    }
    pushAll(embedAttachments(referenced.embeds, "reply-" + String(referenced.id ?? "msg")));
  }
  return collected;
}
