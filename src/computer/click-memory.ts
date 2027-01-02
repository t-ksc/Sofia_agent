import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { sofiaStateDirectory } from "../platform/state-directory.js";

interface StoredTarget {
  key: string;
  origin: string;
  selector: string;
  updatedAt: number;
}

interface ClickMemoryFile {
  version: 1;
  targets: StoredTarget[];
}

export interface LearnedClickTarget {
  key: string;
  origin: string;
  selector: string;
}

/**
 * Owner-isolated, origin-scoped click locator memory.
 * Only stable selectors are persisted; screenshots, page contents, form values,
 * cookies, and credentials are deliberately excluded.
 */
export class ClickMemoryStore {
  private readonly filePath: string;
  private readonly ownerHash: string;

  constructor(ownerId: string, filePath = path.join(sofiaStateDirectory("computer"), "click-memory.json")) {
    if (!ownerId.trim() || ownerId.length > 512) throw new Error("A valid click-memory owner is required.");
    this.ownerHash = createHash("sha256").update(ownerId).digest("hex");
    this.filePath = path.resolve(filePath);
  }

  async list(origin: string): Promise<LearnedClickTarget[]> {
    const file = await this.read();
    return file.targets
      .filter((target) => target.origin === origin && target.key.length <= 1024 && target.selector.length <= 2048)
      .map(({ key, selector }) => ({ key, origin, selector }));
  }

  async remember(target: LearnedClickTarget): Promise<void> {
    if (!target.key.trim() || target.key.length > 1024 ||
        !target.origin.trim() || target.origin.length > 512 ||
        !target.selector.trim() || target.selector.length > 2048) {
      throw new Error("Invalid learned click target.");
    }
    const file = await this.read();
    const now = Date.now();
    const targets = file.targets.filter((item) =>
      !(item.key === target.key && item.origin === target.origin));
    targets.push({ ...target, updatedAt: now });
    const retained = targets
      .filter((item) => Number.isFinite(item.updatedAt) && now - item.updatedAt < 30 * 24 * 60 * 60 * 1000)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 500);
    await this.write({ version: 1, targets: retained });
  }

  private async read(): Promise<ClickMemoryFile> {
    try {
      const stat = await lstat(this.filePath);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Click-memory path must be a regular file.");
      const parsed = JSON.parse(await readFile(this.filePath, "utf8")) as Partial<{
        version: number;
        owners: Record<string, ClickMemoryFile>;
      }>;
      if (parsed.version !== 1 || !parsed.owners || typeof parsed.owners !== "object") {
        throw new Error("Click-memory file has an unsupported format.");
      }
      const owned = parsed.owners[this.ownerHash];
      if (!owned) return { version: 1, targets: [] };
      if (owned.version !== 1 || !Array.isArray(owned.targets)) throw new Error("Click-memory owner data is invalid.");
      return {
        version: 1,
        targets: owned.targets.filter((item): item is StoredTarget =>
          Boolean(item) && typeof item.key === "string" && typeof item.origin === "string" &&
          typeof item.selector === "string" && typeof item.updatedAt === "number"),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, targets: [] };
      throw error;
    }
  }

  private async write(owned: ClickMemoryFile): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(path.dirname(this.filePath), 0o700);
    let owners: Record<string, ClickMemoryFile> = {};
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf8")) as {
        version?: number; owners?: Record<string, ClickMemoryFile>;
      };
      if (raw.version === 1 && raw.owners && typeof raw.owners === "object") owners = raw.owners;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    owners[this.ownerHash] = owned;
    const tempPath = this.filePath + "." + randomUUID() + ".tmp";
    await writeFile(tempPath, JSON.stringify({ version: 1, owners }), { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") await chmod(tempPath, 0o600);
    await rename(tempPath, this.filePath);
    if (process.platform !== "win32") await chmod(this.filePath, 0o600);
  }
}
