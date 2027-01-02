export interface DiscordOutboundFile {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}

export interface DiscordOutboundPayload {
  content: string;
  components?: unknown[];
  files?: DiscordOutboundFile[];
  replyToMessageId?: string;
}

function safeFilename(name: string): string {
  const trimmed = name.trim().replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return trimmed || "attachment.bin";
}

/** Encode a Discord Create Message body as multipart/form-data with optional files. */
export function encodeDiscordMultipart(payload: DiscordOutboundPayload): { body: Buffer; contentType: string } {
  const boundary = "----sofia" + Date.now().toString(16) + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  const json = JSON.stringify({
    content: payload.content,
    ...(payload.components ? { components: payload.components } : {}),
    ...(payload.files?.length
      ? { attachments: payload.files.map((file, index) => ({ id: index, filename: safeFilename(file.filename) })) }
      : {}),
    ...(payload.replyToMessageId && /^\d{1,24}$/.test(payload.replyToMessageId)
      ? { message_reference: { message_id: payload.replyToMessageId, fail_if_not_exists: false } }
      : {}),
  });
  chunks.push(Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Type: application/json\r\n\r\n${json}\r\n`,
  ));
  for (const [index, file] of (payload.files ?? []).entries()) {
    const filename = safeFilename(file.filename);
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files[${index}]"; filename="${filename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
    ));
    chunks.push(Buffer.from(file.bytes));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

export function discordJsonBody(payload: DiscordOutboundPayload): string {
  return JSON.stringify({
    content: payload.content,
    ...(payload.components ? { components: payload.components } : {}),
    ...(payload.replyToMessageId && /^\d{1,24}$/.test(payload.replyToMessageId)
      ? { message_reference: { message_id: payload.replyToMessageId, fail_if_not_exists: false } }
      : {}),
  });
}
