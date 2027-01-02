import { MAX_ATTACHMENT_BYTES } from "./types.js";
import { assertPublicDownloadHost, assertSafeDownloadUrl } from "./ssrf.js";

export interface DownloadOptions {
  fetchImpl?: typeof fetch;
  allowedHosts?: readonly string[];
  maxBytes?: number;
  timeoutMs?: number;
  /** Test-only: skip DNS checks when a mock fetch is injected. */
  skipDnsCheck?: boolean;
}

async function readLimited(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("Attachment exceeds the size limit.");
  }
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new Error("Attachment exceeds the size limit.");
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("Attachment exceeds the size limit.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function downloadAttachment(url: string, options: DownloadOptions = {}): Promise<{ bytes: Buffer; contentType?: string }> {
  const maxBytes = options.maxBytes ?? MAX_ATTACHMENT_BYTES;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const fetchImpl = options.fetchImpl ?? fetch;
  let current = assertSafeDownloadUrl(url, options.allowedHosts);
  for (let hop = 0; hop < 4; hop += 1) {
    if (!options.skipDnsCheck) await assertPublicDownloadHost(current.hostname);
    const response = await fetchImpl(current, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,*/*" },
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new Error("Attachment redirect omitted a location.");
      current = assertSafeDownloadUrl(new URL(location, current).toString(), options.allowedHosts);
      continue;
    }
    if (!response.ok) throw new Error("Attachment download failed.");
    const bytes = await readLimited(response, maxBytes);
    const contentType = response.headers.get("content-type") ?? undefined;
    return { bytes, ...(contentType ? { contentType } : {}) };
  }
  throw new Error("Attachment download exceeded the redirect limit.");
}

export function decodeBase64Payload(value: string, maxBytes = MAX_ATTACHMENT_BYTES): Buffer {
  const trimmed = value.trim().replace(/^data:[^;]+;base64,/, "");
  if (!trimmed || trimmed.length > Math.ceil(maxBytes * 4 / 3) + 16) {
    throw new Error("Attachment exceeds the size limit.");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) throw new Error("Attachment base64 is invalid.");
  const bytes = Buffer.from(trimmed, "base64");
  if (bytes.length === 0 || bytes.length > maxBytes) throw new Error("Attachment exceeds the size limit.");
  return bytes;
}
