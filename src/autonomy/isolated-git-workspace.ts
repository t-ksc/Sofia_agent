import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createNodeWorkspaceRuntime } from "../platform/local-runtime.js";
import { ContainerSandbox } from "../sandbox.js";
import type { WorkspaceRuntime } from "../platform/runtime.js";
import type { RepositorySnapshot } from "./autonomous-development-coordinator.js";

const execFileAsync = promisify(execFile);
const SECRET_PATH = /^(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_(?:rsa|ed25519)|credentials(?:\.json)?|secrets?(?:\.json|\.ya?ml)?|.*\.(?:pem|key|p12|pfx))$/i;
const SAFE_COMMANDS = new Set(["npm", "pnpm", "yarn", "tsc"]);
const SAFE_GIT = new Set(["init", "remote", "fetch", "checkout", "status", "diff", "add", "commit", "push", "rev-parse", "ls-files", "config"]);

export interface GitWorkspaceCommandResult {
  stdout: string;
  stderr: string;
  code: number;
}
export interface IsolatedGitWorkspaceOptions {
  repository: string;
  token: string;
  tempRoot?: string;
  branchPrefix?: string;
  commandTimeoutMs?: number;
  maxOutputBytes?: number;
  /** Test seam; production defaults to child_process.execFile (never a shell). */
  execute?: (file: string, args: string[], options: { cwd: string; timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }) => Promise<GitWorkspaceCommandResult>;
}
export interface IsolatedGitWorkspace {
  readonly root: string;
  readonly branch: string;
  readonly baseSha: string;
  readonly runtime: WorkspaceRuntime;
  run(command: string, args?: string[]): Promise<GitWorkspaceCommandResult>;
  git(args: string[]): Promise<GitWorkspaceCommandResult>;
  changedPaths(): Promise<string[]>;
  diffStat(): Promise<string>;
  commit(message: string): Promise<string[]>;
  push(): Promise<void>;
  close(): Promise<void>;
}

function safePath(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("\\") || /^[a-z]:/i.test(value)) return false;
  const parts = value.split("/");
  return !parts.some(part => !part || part === "." || part === ".." || [".git", "node_modules", ".sofia", "dist", ".next", "coverage"].includes(part.toLowerCase()) || SECRET_PATH.test(part));
}
function cleanEnvironment(): NodeJS.ProcessEnv {
  const blocked = /(?:TOKEN|SECRET|PASSWORD|PRIVATE.?KEY|API.?KEY|AUTHORIZATION|AWS_ACCESS_KEY|AWS_SECRET|NPM_TOKEN|COOKIE|CREDENTIAL)/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !blocked.test(key)));
}
function assertSuccess(result: GitWorkspaceCommandResult, label: string): GitWorkspaceCommandResult {
  if (result.code !== 0) throw new Error(label + " failed (exit " + result.code + "): " + result.stderr.slice(0, 1500));
  return result;
}

/**
 * Creates a disposable, per-task Git checkout. Git metadata is managed only by
 * this adapter; Sofia's ordinary WorkspaceRuntime still cannot access .git.
 * The access token is injected into Git's process environment, never its argv,
 * remote URL, workspace files, or returned command output.
 */
export async function createIsolatedGitWorkspace(
  snapshot: RepositorySnapshot,
  taskId: string,
  options: IsolatedGitWorkspaceOptions,
): Promise<IsolatedGitWorkspace> {
  const [owner, name, ...extra] = options.repository.split("/");
  if (!owner || !name || extra.length || !/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name) || owner === "." || owner === ".." || name === "." || name === ".." || !options.token.trim()) throw new Error("A valid GitHub repository and token are required.");
  if (!/^[a-f0-9]{40}$/i.test(snapshot.baseSha)) throw new Error("Workspace base commit SHA is invalid.");
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(taskId) || taskId.includes("..") || taskId.endsWith(".")) throw new Error("Task ID contains unsupported characters.");

  const prefix = options.branchPrefix ?? "sofia/autonomy";
  if (!/^[a-zA-Z0-9._/-]{1,100}$/.test(prefix) || prefix.includes("..") || prefix.startsWith("/") || prefix.endsWith("/") || prefix.includes("//")) throw new Error("Workspace branch prefix is invalid.");
  const branch = prefix.replace(/\/$/, "") + "/" + taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const root = await mkdtemp(path.join(options.tempRoot ?? os.tmpdir(), "sofia-git-"));
  const timeout = options.commandTimeoutMs ?? 120_000;
  const maxBuffer = options.maxOutputBytes ?? 8 * 1024 * 1024;
  const execute: NonNullable<IsolatedGitWorkspaceOptions["execute"]> = options.execute ?? (async (file: string, args: string[], config: { cwd: string; timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv }) => {
    try {
      const result = await execFileAsync(file, args, {
        cwd: config.cwd, timeout: config.timeout, maxBuffer: config.maxBuffer,
        windowsHide: true, env: config.env,
      });
      return { stdout: result.stdout, stderr: result.stderr, code: 0 };
    } catch (error) {
      const e = error as { stdout?: string; stderr?: string; code?: number; killed?: boolean; signal?: string };
      return { stdout: e.stdout ?? "", stderr: e.stderr ?? String(error), code: typeof e.code === "number" ? e.code : e.killed || e.signal ? 124 : 1 };
    }
  });
  const auth = "Basic " + Buffer.from("x-access-token:" + options.token.trim()).toString("base64");
  const gitEnv = {
    ...cleanEnvironment(),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: "AUTHORIZATION: " + auth,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "echo",
  };
  const invoke = async (file: string, args: string[], env = cleanEnvironment()) =>
    execute(file, args, { cwd: root, timeout, maxBuffer, env });
  const git = async (args: string[]) => {
    if (!SAFE_GIT.has(args[0] ?? "")) throw new Error("Git command is not permitted in the isolated workspace.");
    if (args[0] === "config" && !(args[1] === "--local" && ["user.name", "user.email"].includes(args[2] ?? ""))) throw new Error("Only local Git author identity configuration is permitted.");
    if (args.some(arg => arg.startsWith("--upload-pack") || arg.startsWith("--receive-pack") || arg === "--config-env")) {
      throw new Error("Unsafe Git option rejected.");
    }
    const result = await invoke("git", args, gitEnv);
    if (result.stderr.includes(options.token) || result.stdout.includes(options.token)) {
      throw new Error("Git command output unexpectedly contained credential material.");
    }
    return result;
  };
  try {
    assertSuccess(await git(["init", "--quiet"]), "git init");
    assertSuccess(await git(["remote", "add", "origin", "https://github.com/" + owner + "/" + name + ".git"]), "git remote add");
    assertSuccess(await git(["fetch", "--no-tags", "--depth=1", "origin", snapshot.baseSha]), "git fetch");
    assertSuccess(await git(["checkout", "--quiet", "-b", branch, "FETCH_HEAD"]), "git checkout");
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    throw error;
  }

  let closed = false;
  const ensureOpen = () => { if (closed) throw new Error("Isolated Git workspace is already closed."); };
  return {
    root, branch, baseSha: snapshot.baseSha,
    runtime: createNodeWorkspaceRuntime(root),
    async run(command, args = []) {
      ensureOpen();
      if (!SAFE_COMMANDS.has(path.basename(command))) throw new Error("Command is not permitted in the isolated workspace.");
      const packageManager = path.basename(command);
      if (packageManager === "npm" || packageManager === "pnpm" || packageManager === "yarn") {
        if (!new Set(["test", "run", "ci", "install"]).has(args[0] ?? "")) throw new Error("Only offline dependency preparation and approved verification scripts are permitted.");
        if ((args[0] === "ci" || args[0] === "install") && !(args.includes("--offline") && args.includes("--ignore-scripts"))) throw new Error("Dependency preparation must be offline and lifecycle scripts disabled.");
        if (args[0] === "run" && !new Set(["test", "typecheck", "build", "lint"]).has(args[1] ?? "")) {
          throw new Error("Requested package script is not on the verification allowlist.");
        }
      } else if (packageManager === "tsc" && !args.includes("--noEmit")) {
        throw new Error("TypeScript compiler is permitted only in no-emit mode.");
      }
      const image = process.env.SOFIA_SANDBOX_IMAGE;
      if (process.env.SOFIA_SANDBOX_MODE !== "docker" || !image) {
        throw new Error("Verification requires SOFIA_SANDBOX_MODE=docker and a SHA-256-pinned SOFIA_SANDBOX_IMAGE.");
      }
      const sandbox = new ContainerSandbox({ image });
      return sandbox.run(command, args, {
        workspaceRoot: root,
        cwd: ".",
        timeoutMs: timeout,
        maxOutputBytes: maxBuffer,
        allowNetwork: false,
      });
    },
    async git(args) { ensureOpen(); return git(args); },
    async changedPaths() {
      ensureOpen();
      const results = await Promise.all([
        git(["diff", "--name-only", snapshot.baseSha + "...HEAD"]),
        git(["diff", "--name-only"]),
        git(["diff", "--cached", "--name-only"]),
        git(["ls-files", "--others", "--exclude-standard"]),
      ]);
      const labels = ["committed diff", "working diff", "staged diff", "untracked files"];
      const paths = results.flatMap((result, index) =>
        assertSuccess(result, "git " + labels[index]).stdout.split(/\r?\n/).filter(Boolean),
      );
      if (paths.some(value => !safePath(value))) throw new Error("Workspace diff contains a sensitive or unsafe path.");
      return [...new Set(paths)].sort();
    },
    async diffStat() {
      ensureOpen();
      return assertSuccess(await git(["diff", "--stat", snapshot.baseSha + "...HEAD"]), "git diff stat").stdout;
    },
    async commit(message) {
      ensureOpen();
      const title = message.trim().replace(/[\\r\\n]+/g, " ").slice(0, 180);
      if (!title) throw new Error("A non-empty commit message is required.");
      assertSuccess(await git(["add", "--all"]), "git add");
      const staged = assertSuccess(await git(["diff", "--cached", "--name-only"]), "git staged paths")
        .stdout.split(/\\r?\\n/).filter(Boolean);
      if (!staged.length) throw new Error("Refusing to create an empty workspace commit.");
      if (staged.some(value => !safePath(value))) throw new Error("Staged changes contain a sensitive or unsafe path.");
      assertSuccess(await git(["config", "--local", "user.name", "Sofia Agent"]), "git author name");
      assertSuccess(await git(["config", "--local", "user.email", "sofia-agent[bot]@users.noreply.github.com"]), "git author email");
      assertSuccess(await git(["commit", "-m", title]), "git commit");
      return [...new Set(staged)].sort();
    },
    async push() {
      ensureOpen();
      const paths = await this.changedPaths();
      if (!paths.length) throw new Error("Refusing to push an empty workspace branch.");
      assertSuccess(await git(["push", "--set-upstream", "origin", "HEAD:refs/heads/" + branch]), "git push");
    },
    async close() {
      if (closed) return;
      closed = true;
      await rm(root, { recursive: true, force: true });
    },
  };
}

export function isSafeGitWorkspacePath(value: string): boolean {
  return safePath(value);
}

/** Run one complete task against a disposable checkout and always remove it afterward. */
export async function withIsolatedGitWorkspace<T>(
  snapshot: RepositorySnapshot,
  taskId: string,
  options: IsolatedGitWorkspaceOptions,
  operation: (workspace: IsolatedGitWorkspace) => Promise<T>,
): Promise<T> {
  const workspace = await createIsolatedGitWorkspace(snapshot, taskId, options);
  try {
    return await operation(workspace);
  } finally {
    await workspace.close();
  }
}
