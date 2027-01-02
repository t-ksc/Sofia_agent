import assert from "node:assert/strict";
import test from "node:test";
import { encodePngRgba } from "./png.js";
import { gifFirstFramePng } from "./gif.js";
import { extractPdfText } from "./pdf-text.js";
import { sniffMediaKind } from "./sniff.js";
import { assertSafeDownloadUrl } from "./ssrf.js";
import { ingestApiImages, ingestDiscordAttachments, ingestMessagingAttachments } from "./ingest.js";
import { collectDiscordMessageAttachments } from "./discord-attachments.js";
import { telegramMessageAttachments, telegramMessageText, createTelegramAdapter } from "../integrations/messaging/telegram.js";
import { decodeBase64Payload } from "./download.js";

const PNG = encodePngRgba({
  width: 2,
  height: 2,
  data: Buffer.from([
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 255, 255, 255, 0, 255,
  ]),
});

const GIF_1X1 = Buffer.from("R0lGODlhAQABAIABAP///wAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64");

const PDF = Buffer.from(`%PDF-1.1
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >> endobj
4 0 obj << /Length 51 >> stream
BT /F1 12 Tf 10 100 Td (Hello PDF text) Tj ET
endstream
endobj
trailer << /Root 1 0 R >>
%%EOF
`);

test("sniffs png jpeg gif pdf and text payloads", () => {
  assert.equal(sniffMediaKind(PNG), "image/png");
  assert.equal(sniffMediaKind(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffMediaKind(GIF_1X1), "image/gif");
  assert.equal(sniffMediaKind(PDF), "application/pdf");
  assert.equal(sniffMediaKind(Buffer.from("สวัสดี Sofia"), "text/plain", "note.txt"), "text/plain");
});

test("SSRF guard blocks private and credentialed attachment URLs", () => {
  assert.throws(() => assertSafeDownloadUrl("https://127.0.0.1/secret.png"), /private/);
  assert.throws(() => assertSafeDownloadUrl("http://cdn.discordapp.com/a.png"), /HTTPS/);
  assert.throws(() => assertSafeDownloadUrl("https://user:pass@cdn.discordapp.com/a.png"), /credentials/);
  assert.equal(assertSafeDownloadUrl("https://cdn.discordapp.com/attachments/1/2/a.png", ["cdn.discordapp.com"]).hostname, "cdn.discordapp.com");
});

test("GIF first frame converts to PNG for the vision route", () => {
  const png = gifFirstFramePng(GIF_1X1);
  assert.ok(png);
  assert.equal(sniffMediaKind(png!), "image/png");
});

test("cheap PDF extractor reads uncompressed text operators", () => {
  assert.match(extractPdfText(PDF), /Hello PDF text/);
});

test("Discord payloads collect attachments, image embeds, and replied-to images", () => {
  const attachments = collectDiscordMessageAttachments({
    id: "1",
    attachments: [{
      id: "att-1",
      filename: "cat.png",
      content_type: "image/png",
      size: PNG.length,
      url: "https://cdn.discordapp.com/attachments/1/2/cat.png",
    }],
    embeds: [{ type: "image", url: "https://media.discordapp.net/attachments/1/2/embed.png", image: { url: "https://media.discordapp.net/attachments/1/2/embed.png" } }],
    referenced_message: {
      id: "0",
      attachments: [{
        id: "att-0",
        filename: "prior.jpg",
        content_type: "image/jpeg",
        url: "https://cdn.discordapp.com/attachments/1/2/prior.jpg",
      }],
    },
  });
  assert.equal(attachments.length, 3);
  assert.equal(attachments[0]?.filename, "cat.png");
  assert.ok(attachments.some((item) => item.filename === "prior.jpg"));
});

test("Discord ingest downloads CDN images through a mocked fetch", async () => {
  const media = await ingestDiscordAttachments([{
    id: "att-1",
    filename: "cat.png",
    contentType: "image/png",
    url: "https://cdn.discordapp.com/attachments/1/2/cat.png",
  }], {
    skipDnsCheck: true,
    fetchImpl: (async () => new Response(new Uint8Array(PNG), { status: 200, headers: { "content-type": "image/png" } })) as typeof fetch,
  });
  assert.equal(media.images.length, 1);
  assert.equal(media.images[0]?.mediaType, "image/png");
});

test("Telegram photo and image documents become attachments, including replies", () => {
  const attachments = telegramMessageAttachments({
    message_id: 9,
    date: 1,
    caption: "นี่คือสินค้า",
    chat: { id: 1, type: "private" },
    photo: [
      { file_id: "small", width: 10, height: 10, file_size: 10 },
      { file_id: "large", width: 100, height: 80, file_size: 4000 },
    ],
    reply_to_message: {
      photo: [{ file_id: "earlier", width: 50, height: 50, file_size: 200 }],
    },
  });
  assert.equal(telegramMessageText({
    message_id: 9, date: 1, caption: "นี่คือสินค้า", chat: { id: 1, type: "private" },
  }), "นี่คือสินค้า");
  assert.deepEqual(attachments.map((item) => item.id), ["large", "earlier"]);
});

test("Telegram adapter accepts photo-only updates", async () => {
  const received: Array<{ text: string; attachments: number }> = [];
  const adapter = createTelegramAdapter({
    async start(_signal, onUpdate) {
      await onUpdate({
        update_id: 1,
        message: {
          message_id: 2,
          date: 1,
          chat: { id: 5, type: "private" },
          from: { id: 5, username: "owner" },
          photo: [{ file_id: "photo-1", width: 20, height: 20, file_size: 12 }],
        },
      });
    },
    async sendMessage() { return { messageId: "1" }; },
    async stop() {},
  });
  await adapter.start(new AbortController().signal, async (message) => {
    received.push({ text: message.text, attachments: message.attachments.length });
  });
  assert.deepEqual(received, [{ text: "", attachments: 1 }]);
});

test("Telegram ingest resolves file ids without exposing bot download URLs", async () => {
  const media = await ingestMessagingAttachments([{
    id: "photo-1",
    filename: "telegram-photo.jpg",
    contentType: "image/jpeg",
  }], {
    resolveBytes: async () => PNG,
  });
  assert.equal(media.images.length, 1);
});

test("API accepts base64 images and extracts PDF/text attachments cheaply", async () => {
  const image = await ingestApiImages([{ base64: PNG.toString("base64"), mediaType: "image/png", filename: "shot.png" }]);
  assert.equal(image.images.length, 1);
  const pdf = await ingestMessagingAttachments([{ id: "pdf-1", filename: "note.pdf", contentType: "application/pdf" }], {
    resolveBytes: async () => PDF,
  });
  assert.match(pdf.extractedText, /Hello PDF text/);
  const text = await ingestMessagingAttachments([{ id: "txt-1", filename: "note.txt", contentType: "text/plain" }], {
    resolveBytes: async () => Buffer.from("รายการสินค้า\nSKU-9"),
  });
  assert.match(text.extractedText, /SKU-9/);
});

test("oversized base64 payloads are rejected before decoding into memory unbounded", () => {
  assert.throws(() => decodeBase64Payload("A".repeat(100), 8), /size limit|invalid/);
});
