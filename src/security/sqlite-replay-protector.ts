import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

type SqliteDatabase = import("node:sqlite").DatabaseSync;

function preparePrivateDatabase(filePath: string): string {
  const absolutePath = filePath === ":memory:" ? filePath : path.resolve(filePath);
  if (absolutePath === ":memory:" || process.platform === "win32") return absolutePath;
  fs.mkdirSync(path.dirname(absolutePath), { recursive: true, mode: 0o700 });
  try {
    const fd = fs.openSync(absolutePath, "wx", 0o600);
    fs.closeSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = fs.lstatSync(absolutePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("Replay protection database must be a regular file, not a symbolic link.");
  }
  const mode = stat.mode & 0o777;
  const privateMode = mode & 0o600;
  if (privateMode !== mode) fs.chmodSync(absolutePath, privateMode);
  return absolutePath;
}

/**
 * Durable, cross-process replay protection for a shared SQLite database.
 *
 * Use a database on a persistent volume shared by all participating workers.
 * This is not a distributed solution when workers run on separate hosts with
 * separate local disks; those deployments need a shared transactional store.
 */
export class SqliteReplayProtector {
  private constructor(
    private readonly db: SqliteDatabase,
    private readonly filePath: string,
    private readonly ttlMs: number,
    private readonly maxEntries: number,
    private readonly namespace: string,
  ) {}

  static async open(options: {
    filePath: string;
    ttlMs?: number;
    maxEntries?: number;
    namespace?: string;
  }): Promise<SqliteReplayProtector> {
    const ttlMs = options.ttlMs ?? 120_000;
    const maxEntries = options.maxEntries ?? 100_000;
    const namespace = options.namespace ?? "default";
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 86_400_000) {
      throw new RangeError("Replay TTL must be between 1000 and 86400000 milliseconds.");
    }
    if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 1_000_000) {
      throw new RangeError("Replay capacity must be between 1 and 1000000 entries.");
    }
    if (!namespace.trim() || namespace.length > 200) throw new Error("Invalid replay namespace.");
    const filePath = preparePrivateDatabase(options.filePath);
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(filePath);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_message_replays (
          namespace TEXT NOT NULL,
          nonce_hash TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY(namespace, nonce_hash)
        );
        CREATE INDEX IF NOT EXISTS agent_message_replays_expiry_idx
          ON agent_message_replays(namespace, expires_at);
      `);
      if (filePath !== ":memory:" && process.platform !== "win32") {
        for (const candidate of [filePath, `${filePath}-wal`, `${filePath}-shm`]) {
          try {
            const stat = fs.lstatSync(candidate);
            if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Replay database sidecars must be regular files.");
            const mode = stat.mode & 0o777;
            const privateMode = mode & 0o600;
            if (privateMode !== mode) fs.chmodSync(candidate, privateMode);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      }
      return new SqliteReplayProtector(db, filePath, ttlMs, maxEntries, namespace);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /** Returns false for an already-claimed nonce; throws rather than fail open on storage errors/capacity. */
  accept(nonce: string, now = Date.now()): boolean {
    if (typeof nonce !== "string" || nonce.length < 16 || nonce.length > 512) return false;
    if (!Number.isSafeInteger(now) || now < 0) throw new RangeError("Invalid replay timestamp.");
    const nonceHash = createHash("sha256").update(nonce, "utf8").digest("hex");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(
        "DELETE FROM agent_message_replays WHERE namespace = ? AND expires_at <= ?",
      ).run(this.namespace, now);
      const existing = this.db.prepare(
        "SELECT 1 AS found FROM agent_message_replays WHERE namespace = ? AND nonce_hash = ?",
      ).get(this.namespace, nonceHash);
      if (existing) {
        this.db.exec("COMMIT");
        return false;
      }
      const count = this.db.prepare(
        "SELECT COUNT(*) AS count FROM agent_message_replays WHERE namespace = ?",
      ).get(this.namespace) as { count: number };
      if (count.count >= this.maxEntries) {
        throw new Error("Replay protection capacity reached; refusing new messages until expired entries are removed.");
      }
      const result = this.db.prepare(
        "INSERT OR IGNORE INTO agent_message_replays(namespace, nonce_hash, expires_at, created_at) VALUES (?, ?, ?, ?)",
      ).run(this.namespace, nonceHash, now + this.ttlMs, now);
      this.db.exec("COMMIT");
      if (Number(result.changes) !== 1) return false;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.restrictPermissions();
    return true;
  }

  size(now = Date.now()): number {
    this.db.prepare(
      "DELETE FROM agent_message_replays WHERE namespace = ? AND expires_at <= ?",
    ).run(this.namespace, now);
    const row = this.db.prepare(
      "SELECT COUNT(*) AS count FROM agent_message_replays WHERE namespace = ?",
    ).get(this.namespace) as { count: number };
    this.restrictPermissions();
    return Number(row.count);
  }

  private restrictPermissions(): void {
    if (this.filePath === ":memory:" || process.platform === "win32") return;
    for (const candidate of [this.filePath, `${this.filePath}-wal`, `${this.filePath}-shm`]) {
      try {
        const stat = fs.lstatSync(candidate);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Replay database paths must remain regular files.");
        const mode = stat.mode & 0o777;
        const privateMode = mode & 0o600;
        if (privateMode !== mode) fs.chmodSync(candidate, privateMode);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }

  close(): void { this.db.close(); }
}
