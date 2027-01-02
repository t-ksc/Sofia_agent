import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { sofiaStateDirectory } from "../platform/state-directory.js";
import { vaultEmptyNotice, vaultRemovedNotice } from "../persona/i18n.js";

export interface VaultEntryPublic {
  origin: string;
  username: string;
  updatedAt: string;
}

interface VaultEntrySecret extends VaultEntryPublic {
  password: string;
}

interface VaultFile {
  version: 1;
  salt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

function ownerKey(ownerId: string): string {
  return createHash("sha256").update(ownerId.trim() || "anonymous").digest("hex");
}

export function normalizeVaultOrigin(input: string): string {
  const url = new URL(input.includes("://") ? input : "https://" + input);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Vault origins must be HTTP(S) site origins.");
  }
  return url.origin;
}

function vaultKeyMaterial(secret: string, salt: Buffer): Buffer {
  return scryptSync(secret, salt, 32);
}

function requireVaultSecret(secret = process.env.SOFIA_VAULT_KEY): string {
  const value = secret?.trim();
  if (!value || value.length < 16) {
    throw new Error("SOFIA_VAULT_KEY must be set to a long random secret before using the credential vault.");
  }
  return value;
}

export class CredentialVault {
  constructor(
    private readonly ownerId: string,
    private readonly root = sofiaStateDirectory("vault"),
    private readonly secret = process.env.SOFIA_VAULT_KEY,
  ) {}

  private filePath(): string {
    return path.join(this.root, ownerKey(this.ownerId) + ".json");
  }

  private async readEntries(): Promise<VaultEntrySecret[]> {
    try {
      const raw = JSON.parse(await fs.readFile(this.filePath(), "utf8")) as VaultFile;
      const salt = Buffer.from(raw.salt, "hex");
      const iv = Buffer.from(raw.iv, "hex");
      const tag = Buffer.from(raw.tag, "hex");
      const decipher = createDecipheriv("aes-256-gcm", vaultKeyMaterial(requireVaultSecret(this.secret), salt), iv);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(Buffer.from(raw.ciphertext, "hex")), decipher.final()]).toString("utf8");
      const parsed = JSON.parse(plaintext) as VaultEntrySecret[];
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  private async writeEntries(entries: VaultEntrySecret[]): Promise<void> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", vaultKeyMaterial(requireVaultSecret(this.secret), salt), iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(entries), "utf8"), cipher.final()]);
    const payload: VaultFile = {
      version: 1,
      salt: salt.toString("hex"),
      iv: iv.toString("hex"),
      tag: cipher.getAuthTag().toString("hex"),
      ciphertext: ciphertext.toString("hex"),
    };
    const file = this.filePath();
    const temporary = file + ".tmp";
    await fs.writeFile(temporary, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
    await fs.rename(temporary, file);
  }

  async save(originInput: string, username: string, password: string): Promise<VaultEntryPublic> {
    if (!username.trim() || !password) throw new Error("Vault save requires a username and password.");
    const origin = normalizeVaultOrigin(originInput);
    const entries = await this.readEntries();
    const updatedAt = new Date().toISOString();
    const next = entries.filter((entry) => entry.origin !== origin);
    next.push({ origin, username: username.trim(), password, updatedAt });
    await this.writeEntries(next);
    return { origin, username: username.trim(), updatedAt };
  }

  async list(): Promise<VaultEntryPublic[]> {
    return (await this.readEntries()).map(({ origin, username, updatedAt }) => ({ origin, username, updatedAt }));
  }

  async credentialsForOrigin(pageUrl: string): Promise<{ origin: string; username: string; password: string } | undefined> {
    const origin = normalizeVaultOrigin(pageUrl);
    const match = (await this.readEntries()).find((entry) => entry.origin === origin);
    if (!match) return undefined;
    return { origin: match.origin, username: match.username, password: match.password };
  }

  async delete(originInput: string): Promise<boolean> {
    const origin = normalizeVaultOrigin(originInput);
    const entries = await this.readEntries();
    const next = entries.filter((entry) => entry.origin !== origin);
    if (next.length === entries.length) return false;
    await this.writeEntries(next);
    return true;
  }
}

export type VaultCommand =
  | { type: "save"; origin: string; username: string; password: string }
  | { type: "list" }
  | { type: "delete"; origin: string }
  | { type: "help" };

export function parseVaultCommand(raw: string): VaultCommand | undefined {
  const text = raw.trim().replace(/\s+/g, " ");
  if (!text) return undefined;
  const lower = text.toLowerCase();
  if (lower === "/vault" || lower === "/vault help" || text === "คลังรหัส") return { type: "help" };
  if (lower === "/vault list" || lower === "vault list" || text === "รายการรหัส") return { type: "list" };
  const deleted = text.match(/^(?:\/vault delete|vault delete|ลบรหัส)\s+(\S+)$/i);
  if (deleted?.[1]) return { type: "delete", origin: deleted[1] };
  const saved = text.match(/^(?:\/vault save|vault save|บันทึกรหัส)\s+(\S+)\s+(\S+)\s+(.+)$/i);
  if (saved?.[1] && saved[2] && saved[3]) {
    return { type: "save", origin: saved[1], username: saved[2], password: saved[3] };
  }
  return undefined;
}

export function vaultCommandHelp(): string {
  return [
    "Vault commands / คำสั่งคลังรหัส:",
    "/vault save <site> <username> <password> — save a site login privately",
    "/vault list — list saved sites without secrets",
    "/vault delete <site> — remove a saved login",
    "Passwords are never repeated in chat.",
  ].join("\n");
}

export async function handleVaultCommand(ownerId: string, text: string, vault = new CredentialVault(ownerId)): Promise<string | undefined> {
  const command = parseVaultCommand(text);
  if (!command) return undefined;
  if (command.type === "help") return vaultCommandHelp();
  if (command.type === "list") {
    const entries = await vault.list();
    if (entries.length === 0) return vaultEmptyNotice();
    return ["Saved site logins (secrets hidden):", ...entries.map((entry) => entry.origin + " — " + entry.username)].join("\n");
  }
  if (command.type === "delete") {
    const removed = await vault.delete(command.origin);
    return removed ? vaultRemovedNotice() : "No saved login for that site.";
  }
  const saved = await vault.save(command.origin, command.username, command.password);
  return "Saved login for " + saved.origin + " as " + saved.username + ". The password was stored privately and will not be repeated.";
}
