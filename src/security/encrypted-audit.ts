import { createCipheriv, createDecipheriv, randomBytes, createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SecurityAuditEvent, SecurityAuditSink } from "./audit.js";
import { redactSecrets } from "./guard.js";

export interface AuditEncryptionKeyring {
  activeKeyId: string;
  keys: Readonly<Record<string, Buffer>>;
}

interface AuditEnvelope {
  version: 1;
  algorithm: "AES-256-GCM";
  keyId: string;
  nonce: string;
  tag: string;
  ciphertext: string;
}

function safeId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export class EncryptedFileSecurityAuditSink implements SecurityAuditSink {
  private readonly directory: string;
  private readonly namespaceHash: string;

  constructor(
    namespace: string,
    private readonly keyring: AuditEncryptionKeyring,
    root = path.join(os.tmpdir(), "sofia-security-audit"),
  ) {
    if (!namespace || namespace.length > 200) throw new Error("Invalid audit namespace");
    if (!keyring.activeKeyId || !keyring.keys[keyring.activeKeyId]) throw new Error("Active audit key is unavailable");
    for (const key of Object.values(keyring.keys)) {
      if (key.length !== 32) throw new Error("Audit encryption keys must be exactly 32 bytes");
    }
    this.namespaceHash = createHash("sha256").update(namespace).digest("hex");
    this.directory = path.join(root, this.namespaceHash);
  }

  private aad(eventId: string, keyId: string): Buffer {
    return Buffer.from("sofia:security-audit:v1:" + this.namespaceHash + ":" + eventId + ":" + keyId);
  }

  private encrypt(event: SecurityAuditEvent): AuditEnvelope {
    const keyId = this.keyring.activeKeyId;
    const key = this.keyring.keys[keyId];
    if (!key || key.length !== 32) throw new Error("Active audit encryption key is invalid");
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(this.aad(event.id, keyId));
    const plaintext = Buffer.from(JSON.stringify(redactSecrets(event)), "utf8");
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      version: 1, algorithm: "AES-256-GCM", keyId,
      nonce: nonce.toString("base64"), tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  }

  private decrypt(eventId: string, envelope: AuditEnvelope): SecurityAuditEvent {
    if (envelope.version !== 1 || envelope.algorithm !== "AES-256-GCM") throw new Error("Unsupported audit envelope");
    const key = this.keyring.keys[envelope.keyId];
    if (!key || key.length !== 32) throw new Error("Unknown or invalid audit key ID");
    const nonce = Buffer.from(envelope.nonce, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    if (nonce.length !== 12 || tag.length !== 16) throw new Error("Malformed encrypted audit record");
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(this.aad(eventId, envelope.keyId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const event = JSON.parse(plaintext.toString("utf8")) as SecurityAuditEvent;
    if (event.id !== eventId) throw new Error("Audit event identity mismatch");
    return event;
  }

  async record(event: SecurityAuditEvent): Promise<void> {
    if (!safeId(event.id)) throw new Error("Audit event ID must be a UUID");
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    await fs.chmod(this.directory, 0o700);
    const target = path.join(this.directory, event.id + ".json");
    const temporary = target + "." + randomBytes(8).toString("hex") + ".tmp";
    const envelope = this.encrypt(event);
    try {
      await fs.writeFile(temporary, JSON.stringify(envelope), { encoding: "utf8", mode: 0o600, flag: "wx" });
      // link() creates the final name atomically and fails rather than overwriting an existing event.
      await fs.link(temporary, target);
      await fs.chmod(target, 0o600);
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }

  async list(): Promise<SecurityAuditEvent[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const events: SecurityAuditEvent[] = [];
    for (const name of names.filter(item => item.endsWith(".json")).sort()) {
      const eventId = name.slice(0, -5);
      if (!safeId(eventId)) throw new Error("Unexpected audit record filename");
      const raw: unknown = JSON.parse(await fs.readFile(path.join(this.directory, name), "utf8"));
      if (!raw || typeof raw !== "object") throw new Error("Malformed audit record");
      events.push(this.decrypt(eventId, raw as AuditEnvelope));
    }
    return events;
  }
}
