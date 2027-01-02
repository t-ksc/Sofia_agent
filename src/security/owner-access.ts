import { createHash } from "node:crypto";
import type { ToolEffect } from "./policy.js";

export interface OwnerAccessConfig {
  ownerPrincipals: string[];
  ownerFullAccess: boolean;
  ownerAutoApprove: boolean;
  enforceOwnerGating: boolean;
}

const READ_ONLY_TOOLS = new Set([
  "browser.open",
  "browser.goto",
  "browser.navigate",
  "browser.observe",
  "browser.screenshot",
  "browser.close",
  "browser.profile.list",
  "browser.pdf",
  "workspace.read_file",
  "workspace.list_files",
  "workspace.search",
  "git.diff",
  "payments.capabilities",
  "desktop.system.discover",
  "desktop.workspace.list_files",
  "desktop.workspace.read_file",
  "desktop.screen.capture",
  "vault.list",
]);

function splitIds(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((value) => value.trim()).filter(Boolean);
}

export function ownerFullAccessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.SOFIA_OWNER_FULL_ACCESS?.trim().toLowerCase() === "true";
}

export function loadOwnerPrincipals(env: NodeJS.ProcessEnv = process.env): string[] {
  const principals = new Set<string>();
  for (const value of splitIds(env.SOFIA_OWNER_PRINCIPALS)) principals.add(value);
  for (const value of splitIds(env.SOFIA_BROWSER_OWNER_PRINCIPALS)) principals.add(value);
  // Discord allowlisted users are not owners unless explicitly declared as owners.
  const discordOwners = splitIds(env.SOFIA_OWNER_DISCORD_USER_IDS);
  for (const userId of discordOwners) principals.add("discord:" + userId);
  // Allowed Telegram users are ordinary users, never implicit owners.
  const telegramOwners = new Set([
    ...splitIds(env.SOFIA_OWNER_TELEGRAM_USER_IDS),
    ...splitIds(env.SOFIA_OWNER_TELEGRAM_USER_ID),
  ]);
  for (const userId of telegramOwners) principals.add("telegram:" + userId);
  // A general API key is not an owner credential merely because a bot is configured.
  const apiKey = env.SOFIA_OWNER_API_KEY?.trim() || (ownerFullAccessEnabled(env) || env.SOFIA_BROWSER_AUTO_APPROVE?.trim().toLowerCase() === "owner" ? env.SOFIA_API_KEY?.trim() : undefined);
  if (apiKey) principals.add(createHash("sha256").update(apiKey).digest("hex").slice(0, 32));
  return [...principals];
}

export function loadOwnerAccessConfig(env: NodeJS.ProcessEnv = process.env): OwnerAccessConfig {
  const ownerPrincipals = loadOwnerPrincipals(env);
  return {
    ownerPrincipals,
    ownerFullAccess: ownerFullAccessEnabled(env),
    ownerAutoApprove: (env.SOFIA_OWNER_AUTO_APPROVE ?? "owner").trim().toLowerCase() !== "off",
    enforceOwnerGating: ownerPrincipals.length > 0 || ownerFullAccessEnabled(env),
  };
}

export function isOwnerPrincipal(principalId: string | undefined, owners: readonly string[]): boolean {
  if (!principalId) return false;
  return owners.includes(principalId);
}

export function isReadOnlyTool(name: string, effects: readonly ToolEffect[] = []): boolean {
  if (READ_ONLY_TOOLS.has(name)) return true;
  if (name.startsWith("browser.") && effects.every((effect) => effect === "read" || effect === "browser") &&
      ["browser.open", "browser.goto", "browser.navigate", "browser.observe", "browser.screenshot", "browser.close"].includes(name)) {
    return true;
  }
  return effects.length > 0 && effects.every((effect) => effect === "read");
}

export function isSideEffectingTool(name: string, effects: readonly ToolEffect[] = [], input: Record<string, unknown> = {}): boolean {
  // http.fetch is a public read tool for GET/HEAD. Its network effect is not a
  // mutation; keep POST owner-gated because it can change remote state.
  if (name === "http.fetch") {
    const method = String(input.method ?? "GET").toUpperCase();
    return method !== "GET" && method !== "HEAD";
  }
  if (isReadOnlyTool(name, effects)) return false;
  if (effects.some((effect) => effect === "write" || effect === "shell" || effect === "network" || effect === "destructive" || effect === "browser")) {
    return true;
  }
  return name.startsWith("browser.") || name.startsWith("vault.") || name.startsWith("runtime.") || name === "terminal.run" || name === "http.fetch";
}

const IRREVERSIBLE = /(?:purchase|payment|pay now|checkout|place order|submit order|buy now|confirm payment|send (?:message|email|mail)|delete (?:account|data|everything)|ลบ(?:บัญชี|ข้อมูล)|ชำระเงิน|สั่งซื้อ|ส่งข้อความ|ส่งอีเมล)/i;

export function isIrreversibleAction(toolName: string, input: Record<string, unknown>): boolean {
  const haystack = [
    toolName,
    input.selector,
    input.text,
    input.textTarget,
    input.name,
    input.value,
    input.action,
    input.url,
    input.command,
    Array.isArray(input.args) ? input.args.join(" ") : "",
  ].filter((value) => typeof value === "string").join(" ");
  if (IRREVERSIBLE.test(haystack)) return true;
  if ((toolName === "browser.click" || toolName === "browser.action") && /submit|confirm|pay|delete|send/i.test(haystack) &&
      /payment|purchase|checkout|order|email|message|account/i.test(haystack)) {
    return true;
  }
  return false;
}
