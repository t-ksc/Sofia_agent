import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { sofiaStateDirectory } from "../platform/state-directory.js";

function profileKey(profileId: string): string {
  return createHash("sha256").update(profileId.trim() || "anonymous").digest("hex");
}

export function browserCookiePath(profileId: string, root = sofiaStateDirectory("browser-cookies")): string {
  return path.join(root, profileKey(profileId) + ".json");
}

export async function loadBrowserStorageState(profileId: string, root?: string): Promise<string | undefined> {
  try {
    const file = browserCookiePath(profileId, root);
    const raw = await fs.readFile(file, "utf8");
    JSON.parse(raw);
    return file;
  } catch {
    return undefined;
  }
}

export async function saveBrowserStorageState(profileId: string, state: unknown, root = sofiaStateDirectory("browser-cookies")): Promise<void> {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const file = browserCookiePath(profileId, root);
  const temporary = file + ".tmp";
  await fs.writeFile(temporary, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  await fs.rename(temporary, file);
}
