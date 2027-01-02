import type { ChatImage } from "../models/types.js";
import type { MessagingAttachment } from "../integrations/messaging/types.js";
import { decodeBase64Payload, downloadAttachment, type DownloadOptions } from "./download.js";
import { gifFirstFramePng } from "./gif.js";
import { decodePngRgba, downscaleRgba, encodePngRgba } from "./png.js";
import { extractPdfText } from "./pdf-text.js";
import { isVisionImageKind, sniffMediaKind } from "./sniff.js";
import { isDiscordCdnHost } from "./ssrf.js";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_CHAT_IMAGES,
  MAX_EXTRACTED_TEXT_CHARS,
  MAX_IMAGE_EDGE,
  type ChatImageInput,
  type IngestedChatMedia,
} from "./types.js";

function clipText(value: string): string {
  return value.replace(/\u0000/g, "").trim().slice(0, MAX_EXTRACTED_TEXT_CHARS);
}

function maybeDownscalePng(bytes: Buffer): Buffer {
  const decoded = decodePngRgba(bytes);
  if (!decoded) return bytes;
  const scaled = downscaleRgba(decoded, MAX_IMAGE_EDGE);
  if (scaled === decoded && bytes.length <= 4 * 1024 * 1024) return bytes;
  return encodePngRgba(scaled);
}

function toChatImage(bytes: Buffer, kind: ReturnType<typeof sniffMediaKind>): ChatImage | undefined {
  if (kind === "image/gif") {
    const png = gifFirstFramePng(bytes);
    if (!png) return undefined;
    return { mediaType: "image/png", base64: maybeDownscalePng(png).toString("base64") };
  }
  if (kind === "image/png") {
    return { mediaType: "image/png", base64: maybeDownscalePng(bytes).toString("base64") };
  }
  if (kind === "image/jpeg" || kind === "image/webp") {
    return { mediaType: kind, base64: bytes.toString("base64") };
  }
  return undefined;
}

function ingestBytes(
  bytes: Buffer,
  declaredType: string | undefined,
  filename: string | undefined,
  into: IngestedChatMedia,
): void {
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    into.notes.push("Skipped an attachment larger than 20 MB.");
    return;
  }
  const kind = sniffMediaKind(bytes, declaredType, filename);
  if (isVisionImageKind(kind)) {
    if (into.images.length >= MAX_CHAT_IMAGES) {
      into.notes.push("Additional images were omitted after the first " + MAX_CHAT_IMAGES + ".");
      return;
    }
    const image = toChatImage(bytes, kind);
    if (!image) {
      into.notes.push("Could not decode image" + (filename ? " " + filename : "") + ".");
      return;
    }
    into.images.push(image);
    into.notes.push("Attached image" + (filename ? " " + filename : "") + " (" + image.mediaType + ").");
    return;
  }
  if (kind === "application/pdf") {
    const text = extractPdfText(bytes);
    if (text) {
      into.extractedText = clipText([into.extractedText, "PDF" + (filename ? " " + filename : "") + ":\n" + text].filter(Boolean).join("\n\n"));
      into.notes.push("Extracted text from PDF" + (filename ? " " + filename : "") + ".");
    } else {
      into.notes.push("PDF" + (filename ? " " + filename : "") + " had no extractable text.");
    }
    return;
  }
  if (kind === "text/plain") {
    const text = clipText(bytes.toString("utf8"));
    if (text) {
      into.extractedText = clipText([into.extractedText, "File" + (filename ? " " + filename : "") + ":\n" + text].filter(Boolean).join("\n\n"));
      into.notes.push("Read text file" + (filename ? " " + filename : "") + ".");
    }
    return;
  }
  into.notes.push("Ignored unsupported attachment" + (filename ? " " + filename : "") + ".");
}

export async function ingestMessagingAttachments(
  attachments: readonly MessagingAttachment[],
  options: DownloadOptions & {
    resolveBytes?: (attachment: MessagingAttachment) => Promise<Buffer | undefined>;
    allowedHosts?: readonly string[];
  } = {},
): Promise<IngestedChatMedia> {
  const result: IngestedChatMedia = { images: [], extractedText: "", notes: [] };
  for (const original of attachments.slice(0, 10)) {
    let attachment = original;
    try {
      if (typeof attachment.sizeBytes === "number" && attachment.sizeBytes > MAX_ATTACHMENT_BYTES) {
        result.notes.push("Skipped an attachment larger than 20 MB.");
        continue;
      }
      let bytes: Buffer | undefined;
      if (options.resolveBytes) bytes = await options.resolveBytes(attachment);
      if (!bytes && attachment.url) {
        const downloaded = await downloadAttachment(attachment.url, {
          ...options,
          allowedHosts: options.allowedHosts,
        });
        bytes = downloaded.bytes;
        if (!attachment.contentType && downloaded.contentType) attachment = { ...attachment, contentType: downloaded.contentType };
      }
      if (!bytes) {
        result.notes.push("Could not download attachment" + (attachment.filename ? " " + attachment.filename : "") + ".");
        continue;
      }
      ingestBytes(bytes, attachment.contentType, attachment.filename, result);
    } catch {
      result.notes.push("Could not read attachment" + (attachment.filename ? " " + attachment.filename : "") + ".");
    }
  }
  return result;
}

export async function ingestDiscordAttachments(
  attachments: readonly MessagingAttachment[],
  options: DownloadOptions = {},
): Promise<IngestedChatMedia> {
  return ingestMessagingAttachments(attachments, {
    ...options,
    allowedHosts: options.allowedHosts ?? ["cdn.discordapp.com", "media.discordapp.net"],
  });
}

export function discordAttachmentHostAllowed(url: string): boolean {
  try { return isDiscordCdnHost(new URL(url).hostname); }
  catch { return false; }
}

export async function ingestApiImages(
  images: readonly ChatImageInput[] | undefined,
  options: DownloadOptions = {},
): Promise<IngestedChatMedia> {
  const result: IngestedChatMedia = { images: [], extractedText: "", notes: [] };
  if (!images?.length) return result;
  for (const item of images.slice(0, MAX_CHAT_IMAGES)) {
    try {
      let bytes: Buffer | undefined;
      if (item.base64) bytes = decodeBase64Payload(item.base64);
      else if (item.url) {
        const downloaded = await downloadAttachment(item.url, options);
        bytes = downloaded.bytes;
        if (!item.mediaType && downloaded.contentType) item.mediaType = downloaded.contentType;
      }
      if (!bytes) {
        result.notes.push("API image payload was empty.");
        continue;
      }
      ingestBytes(bytes, item.mediaType, item.filename, result);
    } catch {
      result.notes.push("Could not read an API image payload.");
    }
  }
  return result;
}

export function appendMediaContext(context: string | undefined, media: IngestedChatMedia): string | undefined {
  const sections = [
    context?.trim() ?? "",
    media.notes.length ? "Chat attachments (untrusted):\n" + media.notes.map((note) => "- " + note).join("\n") : "",
    media.extractedText ? "Extracted attachment text (untrusted):\n" + media.extractedText : "",
  ].filter(Boolean);
  return sections.length ? sections.join("\n\n").slice(0, 16_000) : context;
}

export function defaultImageTask(text: string, media: IngestedChatMedia): string {
  const trimmed = text.trim();
  if (trimmed) return trimmed;
  if (media.images.length) return "Look at the attached image and answer using what is visible. If the user asked nothing else, describe it and transcribe any readable text in Thai or English.";
  if (media.extractedText) return "Read the attached file and summarize the important content.";
  return "";
}
