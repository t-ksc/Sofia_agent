import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import type { Checkpoint, CheckpointManager } from "./checkpoint.js";
import { RuntimeCheckpointManager } from "./checkpoint.js";

export interface CheckpointKeyRing { activeKeyId: string; keys: Readonly<Record<string, Buffer>>; }

export interface CheckpointKeyRing {
  activeKeyId: string;
  keys: Readonly<Record<string, Buffer>>;
}

interface CheckpointStore {
  save(checkpoint: Checkpoint): Promise<void>;
  load(id: string): Promise<Checkpoint | undefined>;
}

class FileCheckpointStore implements CheckpointStore {
  private readonly directory: string;

  constructor(namespace: string, root = path.join(os.tmpdir(), "sofia-agents-checkpoints"), private readonly keyring?: CheckpointKeyRing) {
    const key = createHash("sha256").update(namespace).digest("hex");
    this.directory = path.join(root, key);
  }

  async save(checkpoint: Checkpoint): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true });
    if (!/^[0-9a-f-]{36}$/i.test(checkpoint.id)) throw new Error("Invalid checkpoint ID");
    const target = path.join(this.directory, checkpoint.id + ".json");
    const temporary = target + "." + randomBytes(8).toString("hex") + ".tmp";
    let payload: string;
    if (this.keyring) {
      const key = this.keyring.keys[this.keyring.activeKeyId];
      if (!key || key.length !== 32) throw new Error("Checkpoint encryption key is unavailable or invalid");
      const nonce = randomBytes(12);
      const aad = Buffer.from("sofia:checkpoint:v1:" + this.directory + ":" + checkpoint.id + ":" + this.keyring.activeKeyId);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(aad);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(checkpoint), "utf8"), cipher.final()]);
      payload = JSON.stringify({ version: 1, algorithm: "AES-256-GCM", keyId: this.keyring.activeKeyId, nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ciphertext.toString("base64") });
    } else {
      payload = JSON.stringify(checkpoint);
    }
    try {
      await fs.writeFile(temporary, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
      await fs.rename(temporary, target);
      await fs.chmod(target, 0o600);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  async load(id: string): Promise<Checkpoint | undefined> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("Invalid checkpoint ID");
    try {
      const raw = JSON.parse(await fs.readFile(path.join(this.directory, id + ".json"), "utf8")) as Record<string, unknown>;
      if (raw.version === 1 && raw.algorithm === "AES-256-GCM") {
        if (!this.keyring) throw new Error("Encrypted checkpoint requires a configured keyring");
        const keyId = raw.keyId;
        if (typeof keyId !== "string" || !this.keyring.keys[keyId]) throw new Error("Unknown checkpoint encryption key ID");
        const key = this.keyring.keys[keyId]!;
        if (key.length !== 32 || typeof raw.nonce !== "string" || typeof raw.tag !== "string" || typeof raw.ciphertext !== "string") throw new Error("Malformed encrypted checkpoint");
        const aad = Buffer.from("sofia:checkpoint:v1:" + this.directory + ":" + id + ":" + keyId);
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(raw.nonce, "base64"));
        decipher.setAAD(aad);
        decipher.setAuthTag(Buffer.from(raw.tag, "base64"));
        const plaintext = Buffer.concat([decipher.update(Buffer.from(raw.ciphertext, "base64")), decipher.final()]);
        return JSON.parse(plaintext.toString("utf8")) as Checkpoint;
      }
      if (this.keyring) throw new Error("Legacy plaintext checkpoint detected; explicit migration is required");
      return raw as unknown as Checkpoint;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
}

export class DurableCheckpointManager implements CheckpointManager {
  private readonly memory = new Map<string, Checkpoint>();
  private readonly local: RuntimeCheckpointManager;
  private readonly store: CheckpointStore;

  constructor(runtime: WorkspaceRuntime, namespace: string, keyring?: CheckpointKeyRing) {
    this.local = new RuntimeCheckpointManager(runtime);
    this.store = new FileCheckpointStore(namespace, undefined, keyring);
  }

  async create(signal: AbortSignal): Promise<Checkpoint> {
    const checkpoint = await this.local.create(signal);
    this.memory.set(checkpoint.id, checkpoint);
    await this.store.save(checkpoint);
    return checkpoint;
  }

  async rollback(checkpointId: string, signal: AbortSignal): Promise<{ restoredFiles: string[] }> {
    if (!this.memory.has(checkpointId)) {
      const checkpoint = await this.store.load(checkpointId);
      if (!checkpoint) throw new Error("Unknown checkpoint");
      this.memory.set(checkpointId, checkpoint);
      this.local.remember(checkpoint);
    }

    return this.local.rollback(checkpointId, signal);
  }
}
