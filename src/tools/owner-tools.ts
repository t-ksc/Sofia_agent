import path from "node:path";
import type { SofiaTool } from "./types.js";
import { fetchPublicUrl } from "./network-fetch.js";
import { redactEnvSecrets } from "../security/env-redact.js";
import { redactSecrets } from "../security/guard.js";
import { CredentialVault } from "../security/vault.js";

const str = (description: string) => ({ type: "string", description });

function redactOutput(value: unknown): unknown {
  return redactEnvSecretsDeepSafe(redactSecrets(value));
}

function redactEnvSecretsDeepSafe(value: unknown): unknown {
  if (typeof value === "string") return redactEnvSecrets(value);
  if (Array.isArray(value)) return value.map(redactEnvSecretsDeepSafe);
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = /(?:token|secret|password|credential|private.?key|authorization|api.?key)/i.test(key)
        ? "[REDACTED]"
        : redactEnvSecretsDeepSafe(item);
    }
    return result;
  }
  return value;
}

export function createOwnerTools(options: { ownerId?: string } = {}): SofiaTool[] {
  const tools: SofiaTool[] = [
    {
      name: "http.fetch",
      description: "Fetch a public HTTP(S) URL. Private, local, and metadata addresses stay blocked.",
      effects: ["network", "read"],
      inputSchema: {
        type: "object",
        properties: {
          url: str("Public HTTP(S) URL"),
          method: { type: "string", enum: ["GET", "HEAD", "POST"] },
          body: str("Optional POST body"),
        },
        required: ["url"],
        additionalProperties: false,
      },
      async execute(input) {
        return fetchPublicUrl(String(input.url), {
          ...(typeof input.method === "string" ? { method: input.method } : {}),
          ...(typeof input.body === "string" ? { body: input.body } : {}),
        });
      },
    },
    {
      name: "runtime.script",
      description: "Run a Python or Node.js script inside the workspace.",
      effects: ["shell"],
      inputSchema: {
        type: "object",
        properties: {
          interpreter: { type: "string", enum: ["python3", "python", "node"] },
          path: str("Workspace-relative script path"),
          args: { type: "array", items: { type: "string" } },
        },
        required: ["interpreter", "path"],
        additionalProperties: false,
      },
      async execute(input, { runtime }) {
        const interpreter = String(input.interpreter);
        const script = String(input.path);
        if (path.isAbsolute(script) || script.includes("..")) throw new Error("Script path must stay inside the workspace.");
        const args = Array.isArray(input.args) ? input.args.map(String) : [];
        const result = await runtime.run(interpreter, [script, ...args], { timeoutMs: 60_000 });
        return redactOutput({ interpreter, path: script, ...result });
      },
    },
    {
      name: "runtime.install",
      description: "Install packages inside the workspace with npm, pnpm, yarn, or pip.",
      effects: ["shell"],
      inputSchema: {
        type: "object",
        properties: {
          manager: { type: "string", enum: ["npm", "pnpm", "yarn", "pip", "pip3"] },
          packages: { type: "array", items: { type: "string" } },
        },
        required: ["manager", "packages"],
        additionalProperties: false,
      },
      async execute(input, { runtime }) {
        const manager = String(input.manager);
        const packages = Array.isArray(input.packages) ? input.packages.map(String) : [];
        if (packages.length === 0 || packages.some((name) => !/^[@a-zA-Z0-9._/-]+$/.test(name))) {
          throw new Error("Package names must be simple registry identifiers.");
        }
        const args = manager.startsWith("pip")
          ? ["-m", "pip", "install", ...packages]
          : ["install", ...packages];
        const command = manager.startsWith("pip") ? "python3" : manager;
        const result = await runtime.run(command, args, { timeoutMs: 120_000 });
        return redactOutput({ manager, packages, ...result });
      },
    },
  ];

  if (options.ownerId) {
    const vault = new CredentialVault(options.ownerId);
    tools.push(
      {
        name: "vault.list",
        description: "List saved site logins for the owner. Never returns passwords.",
        effects: ["read"],
        inputSchema: { type: "object", additionalProperties: false },
        async execute() {
          return { entries: await vault.list() };
        },
      },
      {
        name: "vault.save",
        description: "Save a site login in the owner's encrypted vault. The password is never returned.",
        effects: ["write"],
        inputSchema: {
          type: "object",
          properties: {
            origin: str("Site URL or origin"),
            username: str("Login username"),
            password: str("Login password"),
          },
          required: ["origin", "username", "password"],
          additionalProperties: false,
        },
        async execute(input) {
          const saved = await vault.save(String(input.origin), String(input.username), String(input.password));
          return { ok: true, origin: saved.origin, username: saved.username };
        },
      },
    );
  }

  return tools;
}

export { redactOutput as redactOwnerToolOutput };
