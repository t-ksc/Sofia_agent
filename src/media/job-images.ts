import { promises as fs } from "node:fs";
import path from "node:path";
import { sofiaStateDirectory } from "../platform/state-directory.js";
import type { ChatImage } from "../models/types.js";

export interface StoredJobImages {
  images: ChatImage[];
  extractedText?: string;
}

function fileFor(jobId: string): string {
  if (!/^[0-9a-f-]{36}$/i.test(jobId)) throw new Error("Invalid job id for image store.");
  return path.join(sofiaStateDirectory("job-images"), jobId + ".json");
}

export async function saveJobImages(jobId: string, payload: StoredJobImages): Promise<void> {
  if (!payload.images.length && !payload.extractedText) return;
  const directory = sofiaStateDirectory("job-images");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await fs.writeFile(fileFor(jobId), JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
}

export async function loadJobImages(jobId: string): Promise<StoredJobImages | undefined> {
  try {
    const raw = JSON.parse(await fs.readFile(fileFor(jobId), "utf8")) as StoredJobImages;
    if (!raw || !Array.isArray(raw.images)) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

export async function clearJobImages(jobId: string): Promise<void> {
  await fs.unlink(fileFor(jobId)).catch(() => undefined);
}
