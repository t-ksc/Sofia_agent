import { isBlankPng } from "./png-blank.js";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const DEFAULT_SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_SCREENSHOT_TTL_MS = 15 * 60 * 1000;
const MAX_SCREENSHOT_RUNS = 500;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export interface CapturedScreenshot {
  runId: string;
  principalId?: string;
  bytes: Buffer;
  contentType: "image/png";
  capturedAt: number;
}

export interface ScreenshotCaptureResult {
  screenshotCaptured: true;
  contentType: "image/png";
  byteLength: number;
}

function decodePngBase64(imageBase64: string, maxBytes: number): Buffer | undefined {
  if (typeof imageBase64 !== "string" || imageBase64.length < 16 || imageBase64.length > Math.ceil(maxBytes * 4 / 3) + 8) {
    return undefined;
  }
  if (!BASE64_PATTERN.test(imageBase64)) return undefined;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(imageBase64, "base64");
  } catch {
    return undefined;
  }
  if (bytes.length < PNG_MAGIC.length || bytes.length > maxBytes) return undefined;
  if (!bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) return undefined;
  return bytes;
}

/**
 * Process-local latest-screenshot store keyed by Brain run ID.
 * Concurrent runs stay isolated; Discord delivery consumes only the matching run.
 */
export class BrowserScreenshotStore {
  private readonly latest = new Map<string, CapturedScreenshot[]>();

  constructor(
    private readonly maxBytes = DEFAULT_SCREENSHOT_MAX_BYTES,
    private readonly ttlMs = DEFAULT_SCREENSHOT_TTL_MS,
    private readonly maxRuns = MAX_SCREENSHOT_RUNS,
  ) {}

  private prune(now = Date.now()): void {
    for (const [runId, captures] of this.latest) {
      const fresh = captures.filter((item) => now - item.capturedAt <= this.ttlMs);
      if (fresh.length) this.latest.set(runId, fresh);
      else this.latest.delete(runId);
    }
    while (this.latest.size > this.maxRuns) {
      const oldest = this.latest.keys().next().value as string | undefined;
      if (!oldest) break;
      this.latest.delete(oldest);
    }
  }

  captureFromToolResult(runId: string, principalId: string | undefined, data: unknown): ScreenshotCaptureResult | undefined {
    if (!runId || !data || typeof data !== "object") return undefined;
    this.prune();
    const imageBase64 = (data as { imageBase64?: unknown }).imageBase64;
    if (typeof imageBase64 !== "string") return undefined;
    const bytes = decodePngBase64(imageBase64, this.maxBytes);
    if (!bytes) return undefined;
    // Never store or deliver a blank (single-colour) capture, e.g. about:blank or an unrendered page.
    if (isBlankPng(bytes)) return undefined;
    const captured: CapturedScreenshot = {
      runId,
      bytes,
      contentType: "image/png",
      capturedAt: Date.now(),
      ...(principalId ? { principalId } : {}),
    };
    const existing = this.latest.get(runId) ?? [];
    existing.push(captured);
    this.latest.set(runId, existing.slice(-5));
    return { screenshotCaptured: true, contentType: "image/png", byteLength: bytes.length };
  }

  peekAll(runId: string, principalId?: string): CapturedScreenshot[] {
    const captured = this.latest.get(runId) ?? [];
    return captured
      .filter((item) => item.principalId === principalId)
      .map((item) => ({ ...item, bytes: Buffer.from(item.bytes) }));
  }

  peek(runId: string, principalId?: string): CapturedScreenshot | undefined {
    return this.peekAll(runId, principalId).at(-1);
  }

  takeAll(runId: string, principalId?: string): CapturedScreenshot[] {
    const captured = this.peekAll(runId, principalId);
    if (captured.length) this.latest.delete(runId);
    return captured;
  }

  take(runId: string, principalId?: string): CapturedScreenshot | undefined {
    const captured = this.takeAll(runId, principalId);
    return captured.at(-1);
  }

  clear(runId: string): void {
    this.latest.delete(runId);
  }
}

export const browserScreenshotStore = new BrowserScreenshotStore();

export function redactScreenshotPayload(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  if (!("imageBase64" in (data as Record<string, unknown>))) return data;
  const record = { ...(data as Record<string, unknown>) };
  const raw = record.imageBase64;
  delete record.imageBase64;
  record.screenshotCaptured = true;
  if (typeof raw === "string") record.encodedLength = raw.length;
  return record;
}
