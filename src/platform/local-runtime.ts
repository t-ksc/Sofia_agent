import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { detectPlatform, type WorkspaceRuntime } from "./runtime.js";
import { ContainerSandbox } from "../sandbox.js";

const execFileAsync = promisify(execFile);
const SECRET_NAME = /^(?:\.env(?:\..*)?|id_(?:rsa|ed25519)|credentials(?:\.json)?|secrets?(?:\.json|\.ya?ml)?|.*\.(?:pem|key|p12|pfx))$/i;
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".next", "coverage"]);
const BASE_CHILD_ENV = new Set([
  "PATH", "HOME", "USER", "USERNAME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR", "COMSPEC",
  "PATHEXT", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA",
  "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ", "CI", "NO_COLOR", "FORCE_COLOR",
]);
const BLOCKED_CHILD_ENV = /^(?:NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*|PYTHONPATH|PYTHONHOME|RUBYOPT|PERL5OPT)$/i;
const MAX_SYMLINK_DEPTH = 40;

/** Allow only a baseline of non-sensitive variables, plus any caller-approved names. */
export function safeEnv(extraAllowed: readonly string[] = []): NodeJS.ProcessEnv {
  if (extraAllowed.some((name) => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    throw new Error("Allowed environment variable names must be valid identifiers.");
  }
  const allowed = new Set([...BASE_CHILD_ENV, ...extraAllowed].map((name) => name.toUpperCase()));
  return Object.fromEntries(
    Object.entries(process.env).filter(([name, value]) =>
      typeof value === "string" &&
      allowed.has(name.toUpperCase()) &&
      !BLOCKED_CHILD_ENV.test(name),
    ),
  );
}

const GIT_SUBCOMMANDS = new Set([
  "status", "diff", "log", "show", "rev-parse", "ls-files", "blame", "branch", "tag",
  "add", "commit", "restore", "switch", "checkout", "stash", "reset", "clean", "merge",
  "rebase", "remote", "fetch", "pull", "push", "clone", "apply",
]);
const GIT_DANGEROUS_ARG = /^--(?:upload-pack|receive-pack|exec|exec-path|ext-diff|textconv|config-env|unsafe-paths|output|no-index|config|git-dir|work-tree|ssh-command)(?:=|$)/i;

function isDangerousGitArg(arg: string): boolean {
  // `-c` / `-cname=value` can inject Git configuration; `-C` (copy detection) remains allowed.
  if (arg === "-c" || (arg.startsWith("-c") && !arg.startsWith("--"))) return true;
  return GIT_DANGEROUS_ARG.test(arg);
}

/** Only allow known Git subcommands; reject global options that can alter execution/configuration. */
export function assertSafeGitArgs(args: readonly string[]): void {
  const sub = args[0];
  if (typeof sub !== "string" || sub.startsWith("-") || !GIT_SUBCOMMANDS.has(sub)) {
    throw new Error("Git subcommand is not allowed by Sofia runtime policy.");
  }
  if (args.some((arg) => isDangerousGitArg(arg))) {
    throw new Error("Git option is not allowed by Sofia runtime policy.");
  }
}

function isWithin(base: string, candidate: string): boolean {
  return candidate === base || candidate.startsWith(base + path.sep);
}

function isSensitivePath(p: string): boolean {
  const segments = p.split(/[\\/]+/).filter(Boolean);
  return segments.some((segment) =>
    segment.toLowerCase() === ".git" ||
    segment.toLowerCase() === "node_modules" ||
    SECRET_NAME.test(segment) ||
    segment.toLowerCase() === ".sofia" && segments.some((part) => part.toLowerCase() === "secrets")
  );
}

function assertPathAllowed(p: string): void {
  if (isSensitivePath(p)) throw new Error("Access to sensitive workspace paths is blocked by Sofia runtime policy.");
}

function isPolicyError(error: unknown): boolean {
  return error instanceof Error && (
    error.message === "Workspace path escapes the configured root." ||
    error.message === "Access to sensitive workspace paths is blocked by Sofia runtime policy."
  );
}

export function createNodeWorkspaceRuntime(root = process.cwd()): WorkspaceRuntime {
  const platform = detectPlatform();
  const base = path.resolve(root);
  let realBasePromise: Promise<string> | undefined;
  const realBase = (): Promise<string> => {
    realBasePromise ??= fs.realpath(base);
    return realBasePromise;
  };

  const resolve = (p = "."): string => {
    assertPathAllowed(p);
    const absolute = path.resolve(base, p);
    if (!isWithin(base, absolute)) {
      throw new Error("Workspace path escapes the configured root.");
    }
    return absolute;
  };

  const assertResolvedAllowed = async (resolved: string): Promise<void> => {
    const resolvedBase = await realBase();
    if (!isWithin(resolvedBase, resolved)) {
      throw new Error("Workspace path escapes the configured root.");
    }
    assertPathAllowed(resolved);
    const relative = path.relative(resolvedBase, resolved);
    if (relative) assertPathAllowed(relative);
  };

  const resolveMissingTarget = async (absolute: string): Promise<string> => {
    const missing: string[] = [];
    let probe = absolute;
    for (;;) {
      try {
        const real = await fs.realpath(probe);
        const reconstructed = missing.length === 0 ? real : path.join(real, ...missing.reverse());
        await assertResolvedAllowed(reconstructed);
        return reconstructed;
      } catch (error) {
        if (isPolicyError(error)) throw error;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const parent = path.dirname(probe);
        if (parent === probe) throw error;
        missing.push(path.basename(probe));
        probe = parent;
      }
    }
  };

  const assertSymlinkTargetAllowed = async (absolute: string, depth: number): Promise<void> => {
    if (depth > MAX_SYMLINK_DEPTH) {
      throw new Error("Workspace path escapes the configured root.");
    }
    let stats;
    try {
      stats = await fs.lstat(absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!stats.isSymbolicLink()) return;
    const rawTarget = await fs.readlink(absolute);
    const targetAbsolute = path.resolve(path.dirname(absolute), rawTarget);
    try {
      const realTarget = await fs.realpath(targetAbsolute);
      await assertResolvedAllowed(realTarget);
    } catch (error) {
      if (isPolicyError(error)) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const reconstructed = await resolveMissingTarget(targetAbsolute);
      await assertResolvedAllowed(reconstructed);
    }
    await assertSymlinkTargetAllowed(targetAbsolute, depth + 1);
  };

  // Resolve the deepest existing ancestor so symlinks cannot lexically escape
  // the workspace. This reduces traversal risk; it cannot eliminate OS-level
  // TOCTOU races if an untrusted process can mutate workspace paths concurrently.
  const contained = async (p = "."): Promise<string> => {
    const absolute = resolve(p);
    await assertSymlinkTargetAllowed(absolute, 0);

    const real = await fs.realpath(absolute).catch(async (error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    });
    if (real !== undefined) {
      await assertResolvedAllowed(real);
      return absolute;
    }

    // Target does not exist: resolve the parent directory and re-check the
    // reconstructed path so a missing file cannot be created through a symlink
    // into .env, .git, or .sofia/secrets.
    await resolveMissingTarget(absolute);
    return absolute;
  };

  const run: WorkspaceRuntime["run"] = async (command, args = [], options = {}) => {
    const cwd = await contained(options.cwd ?? ".");
    const timeout = options.timeoutMs ?? 60_000;
    try {
      if (process.env.SOFIA_SANDBOX_MODE === "docker") {
        const image = process.env.SOFIA_SANDBOX_IMAGE;
        if (!image) {
          throw new Error("SOFIA_SANDBOX_IMAGE must name a preloaded SHA-256-pinned container image when SOFIA_SANDBOX_MODE=docker.");
        }
        const sandbox = new ContainerSandbox({ image });
        return await sandbox.run(command, args, {
          workspaceRoot: base,
          cwd: path.relative(base, cwd),
          timeoutMs: timeout,
          maxOutputBytes: 8 * 1024 * 1024,
          allowNetwork: false,
        });
      }

      const result = await execFileAsync(command, args, {
        cwd,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
        timeout,
        env: safeEnv(),
      });
      return { stdout: result.stdout, stderr: result.stderr, code: 0 };
    } catch (error) {
      const e = error as { code?: string | number; stdout?: string; stderr?: string; signal?: string; killed?: boolean };
      const numericCode = typeof e.code === "number" ? e.code : undefined;
      return {
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? String(error),
        code: numericCode ?? (e.killed || e.signal === "SIGTERM" ? 124 : 1),
      };
    }
  };

  return {
    platform,
    async cwd() {
      return base;
    },
    async readFile(p) {
      assertPathAllowed(p);
      return fs.readFile(await contained(p), "utf8");
    },
    async writeFile(p, content) {
      assertPathAllowed(p);
      const target = await contained(p);
      await fs.mkdir(path.dirname(target), { recursive: true });
      // Re-check after creating parents to catch a symlink inserted during mkdir.
      await contained(path.relative(base, target));
      await fs.writeFile(target, content, "utf8");
    },
    async listFiles(p = ".") {
      assertPathAllowed(p);
      return fs.readdir(await contained(p));
    },
    async search(query, p = ".") {
      assertPathAllowed(p);
      const target = await contained(p);
      let pattern: RegExp;
      try {
        pattern = new RegExp(query);
      } catch (error) {
        throw new Error("Invalid search pattern: " + (error instanceof Error ? error.message : String(error)));
      }

      const matches: string[] = [];
      const walk = async (directory: string, relative: string): Promise<void> => {
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          if (IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink() || SECRET_NAME.test(entry.name)) continue;
          const absolute = path.join(directory, entry.name);
          const rel = relative ? path.join(relative, entry.name) : entry.name;
          if (entry.isDirectory()) {
            await walk(absolute, rel);
            continue;
          }
          try {
            const content = await fs.readFile(absolute, "utf8");
            content.split(/\r?\n/).forEach((line, index) => {
              pattern.lastIndex = 0;
              if (pattern.test(line)) matches.push(rel + ":" + (index + 1) + ":" + line);
            });
          } catch {
            // Ignore binary, unreadable, and concurrently removed files.
          }
        }
      };

      await walk(target, "");
      return matches;
    },
    run,
    git: async (args, options = {}) => {
      assertSafeGitArgs(args);
      const cwd = await contained(options.cwd ?? ".");
      try {
        const result = await execFileAsync("git", args, {
          cwd,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          timeout: options.timeoutMs ?? 60_000,
          env: safeEnv(),
        });
        return { stdout: result.stdout, stderr: result.stderr, code: 0 };
      } catch (error) {
        const e = error as { code?: string | number; stdout?: string; stderr?: string; signal?: string; killed?: boolean };
        const numericCode = typeof e.code === "number" ? e.code : undefined;
        return {
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? String(error),
          code: numericCode ?? (e.killed || e.signal === "SIGTERM" ? 124 : 1),
        };
      }
    },
  };
}
