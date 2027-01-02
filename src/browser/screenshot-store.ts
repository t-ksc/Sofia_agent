import { isBlankPng } from "./png-blank.js";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const DEFAULT_SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const SCREENSHOT_RETENTION_MS = 24 * 60 * 60 * 1000;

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
 * Run-scoped screenshot store. Set SOFIA_SCREENSHOT_DIR to a persistent volume
 * to retain captures across process restarts; otherwise it remains in-memory.
 */
export class BrowserScreenshotStore {
  private readonly latest = new Map<string, CapturedScreenshot[]>();

  private readonly storageDir?: string;
  private readonly loaded = new Set<string>();

  constructor(private readonly maxBytes = DEFAULT_SCREENSHOT_MAX_BYTES, storageDir = process.env.SOFIA_SCREENSHOT_DIR) {
    this.storageDir = storageDir?.trim() ? resolve(storageDir) : undefined;
    if (this.storageDir) mkdirSync(this.storageDir, { recursive: true, mode: 0o700 });
  }

  private key(runId: string): string {
    return createHash("sha256").update(runId).digest("hex");
  }

  private load(runId: string): void {
    if (!this.storageDir || this.loaded.has(runId)) return;
    this.loaded.add(runId);
    const manifestPath = join(this.storageDir, this.key(runId) + ".json");
    if (!existsSync(manifestPath)) return;
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Array<{ file: string; principalId?: string; capturedAt: number }>;
      const entries: CapturedScreenshot[] = [];
      for (const item of manifest.slice(-5)) {
        if (!/^[a-f0-9]{64}\.png$/.test(item.file) || !Number.isFinite(item.capturedAt) || Date.now() - item.capturedAt > SCREENSHOT_RETENTION_MS) continue;
        const bytes = readFileSync(join(this.storageDir, item.file));
        if (bytes.length > this.maxBytes || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC) || isBlankPng(bytes)) continue;
        entries.push({ runId, bytes, contentType: "image/png", capturedAt: item.capturedAt, ...(item.principalId ? { principalId: item.principalId } : {}) });
      }
      if (entries.length) this.latest.set(runId, entries);
    } catch {
      // Corrupt or partial persisted captures must never block Brain execution.
    }
  }

  private manifestFiles(runId: string): string[] {
    if (!this.storageDir) return [];
    try {
      const value = JSON.parse(readFileSync(join(this.storageDir, this.key(runId) + ".json"), "utf8")) as unknown;
      if (!Array.isArray(value)) return [];
      return value
        .map((item) => item && typeof item === "object" ? (item as { file?: unknown }).file : undefined)
        .filter((file): file is string => typeof file === "string" && /^[a-f0-9]{64}\\.png$/.test(file));
    } catch {
      return [];
    }
  }

  private removeFiles(files: string[]): void {
    if (!this.storageDir) return;
    for (const file of files) {
      if (!/^[a-f0-9]{64}\\.png$/.test(file)) continue;
      try { unlinkSync(join(this.storageDir, file)); } catch { /* best effort */ }
    }
  }

  private removePersistedRun(runId: string): void {
    if (!this.storageDir) return;
    const files = this.manifestFiles(runId);
    try { unlinkSync(join(this.storageDir, this.key(runId) + ".json")); } catch { /* best effort */ }
    this.removeFiles(files);
  }

  private persist(runId: string, entries: CapturedScreenshot[]): void {
    if (!this.storageDir) return;
    const key = this.key(runId);
    const previousFiles = this.manifestFiles(runId);
    const manifest = entries.slice(-5).map((item) => {
      const file = createHash("sha256")
        .update(key + ":" + item.capturedAt + ":" + (item.principalId ?? "") + ":" + item.bytes.toString("base64"))
        .digest("hex") + ".png";
      const target = join(this.storageDir!, file);
      if (!existsSync(target)) {
        const temporary = target + ".tmp";
        writeFileSync(temporary, item.bytes, { mode: 0o600 });
        renameSync(temporary, target);
      }
      return { file, capturedAt: item.capturedAt, ...(item.principalId ? { principalId: item.principalId } : {}) };
    });
    const target = join(this.storageDir, key + ".json");
    const temporary = target + ".tmp";
    writeFileSync(temporary, JSON.stringify(manifest), { mode: 0o600 });
    renameSync(temporary, target);
    const retainedFiles = new Set(manifest.map((item) => item.file));
    this.removeFiles(previousFiles.filter((file) => !retainedFiles.has(file)));
  }

  captureFromToolResult(runId: string, principalId: string | undefined, data: unknown): ScreenshotCaptureResult | undefined {
    if (!runId || !data || typeof data !== "object") return undefined;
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
    this.load(runId);
    const existing = this.latest.get(runId) ?? [];
    existing.push(captured);
    const retained = existing.slice(-5);
    this.latest.set(runId, retained);
    this.persist(runId, retained);
    return { screenshotCaptured: true, contentType: "image/png", byteLength: bytes.length };
  }

  peekAll(runId: string, principalId?: string): CapturedScreenshot[] {
    this.load(runId);
    const captured = this.latest.get(runId) ?? [];
    return captured
      .filter((item) => !(principalId && item.principalId && item.principalId !== principalId))
      .map((item) => ({ ...item, bytes: Buffer.from(item.bytes) }));
  }

  peek(runId: string, principalId?: string): CapturedScreenshot | undefined {
    return this.peekAll(runId, principalId).at(-1);
  }

  takeAll(runId: string, principalId?: string): CapturedScreenshot[] {
    const visible = this.peekAll(runId, principalId);
    if (!visible.length) return visible;

    // Consume only captures visible to this principal. A filtered read must not
    // delete another principal's screenshots from the shared run manifest.
    if (principalId) {
      const remaining = (this.latest.get(runId) ?? []).filter(
        (item) => item.principalId && item.principalId !== principalId,
      );
      if (remaining.length) {
        this.latest.set(runId, remaining);
        this.persist(runId, remaining);
      } else {
        this.latest.delete(runId);
        this.removePersistedRun(runId);
      }
    } else {
      this.latest.delete(runId);
      this.removePersistedRun(runId);
    }
    return visible;
  }

  take(runId: string, principalId?: string): CapturedScreenshot | undefined {
    const captured = this.takeAll(runId, principalId);
    return captured.at(-1);
  }

  clear(runId: string): void {
    this.latest.delete(runId);
    this.loaded.delete(runId);
    this.removePersistedRun(runId);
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
