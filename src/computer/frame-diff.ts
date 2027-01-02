import { createHash } from "node:crypto";
import type { ComputerFrame } from "./types.js";

export function hashFrameBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function framesDiffer(previous: ComputerFrame | undefined, next: ComputerFrame, sampleStride = 97): boolean {
  if (!previous) return true;
  if (previous.hash !== next.hash) return true;
  if (previous.width !== next.width || previous.height !== next.height) return true;
  const limit = Math.min(previous.bytes.length, next.bytes.length);
  for (let index = 0; index < limit; index += sampleStride) {
    if (previous.bytes[index] !== next.bytes[index]) return true;
  }
  return previous.bytes.length !== next.bytes.length;
}

export function changedFrame(previous: ComputerFrame | undefined, next: ComputerFrame): ComputerFrame | undefined {
  return framesDiffer(previous, next) ? next : undefined;
}

export function treeDelta(previous: string | undefined, next: string): string {
  if (!previous) return next;
  if (previous === next) return "";
  const before = new Set(previous.split("\n"));
  const added: string[] = [];
  for (const line of next.split("\n")) {
    if (!before.has(line)) added.push(line);
  }
  if (added.length === 0) return next === previous ? "" : next.slice(0, 2_000);
  return added.slice(0, 80).join("\n");
}
