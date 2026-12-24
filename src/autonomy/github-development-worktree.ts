import { execFile as nodeExecFile } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { GitHubDevelopmentWorkspace } from "./github-development-sandbox.js";

const execFile = promisify(nodeExecFile);
const BRANCH_PATTERN = /^agent\/issue-(\d+)-repair$/;
const SHA_PATTERN = /^[a-f0-9]{40}$/i;

export interface GitHubDevelopmentWorktreeOptions {
  repoRoot: string;
  /** Exact HTTPS GitHub repository URL expected for origin; credentials are forbidden. */
  expectedRemoteUrl: string;
  tempRoot?: string;
  gitPath?: string;
  timeoutMs?: number;
  runGit?: (args: string[], cwd: string, signal: AbortSignal) => Promise<string>;
}

function assertContained(parent: string, child: string): void {
  const rel = relative(parent, child);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new Error("Disposable worktree path escaped its configured temporary root.");
  }
}

function canonicalGitHubRemote(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Expected repository remote must be a valid HTTPS GitHub URL."); }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port ||
      url.username || url.password || url.search || url.hash ||
      !/^\\/[^/]+\\/[^/]+(?:\\.git)?$/.test(url.pathname)) {
    throw new Error("Only credential-free HTTPS remotes on github.com are allowed.");
  }
  return "https://github.com" + url.pathname.replace(/\\.git$/, "");
}

export function createGitHubDevelopmentWorktreeResolver(options: GitHubDevelopmentWorktreeOptions) {
  const expectedRemote = canonicalGitHubRemote(options.expectedRemoteUrl);
  const git = options.runGit ?? (async (args: string[], cwd: string, signal: AbortSignal) => {
    if (signal.aborted) throw new Error("Git operation cancelled.");
    const result = await execFile(options.gitPath ?? "git", args, {
      cwd, timeout: options.timeoutMs ?? 30_000, maxBuffer: 1_048_576,
      windowsHide: true, signal, shell: false,
      env: {
        PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "",
        USERPROFILE: process.env.USERPROFILE ?? "", SYSTEMROOT: process.env.SYSTEMROOT ?? "",
        SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? "", GIT_TERMINAL_PROMPT: "0",
      },
    });
    return String(result.stdout ?? "").trim();
  });

  return async (branch: string, signal: AbortSignal): Promise<GitHubDevelopmentWorkspace> => {
    const match = BRANCH_PATTERN.exec(branch);
    if (!match || !Number.isSafeInteger(Number(match[1]))) {
      throw new Error("Only issue-scoped Sofia repair branches may be checked out.");
    }
    if (signal.aborted) throw new Error("Worktree creation cancelled.");
    const repoRoot = await realpath(options.repoRoot);
    const tempRoot = await realpath(resolve(options.tempRoot ?? tmpdir()));
    const worktreeRoot = await mkdtemp(resolve(tempRoot, "sofia-github-repair-"));
    const canonicalWorktree = await realpath(worktreeRoot);
    assertContained(tempRoot, canonicalWorktree);
    let registered = false;
    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      let removeError: unknown;
      if (registered) {
        try { await git(["worktree", "remove", "--force", canonicalWorktree], repoRoot, new AbortController().signal); }
        catch (error) { removeError = error; }
      }
      try { await rm(canonicalWorktree, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }); }
      catch (error) { removeError ??= error; }
      if (removeError) throw new Error("Disposable worktree cleanup failed; host intervention is required.");
    };
    try {
      const configuredRemote = await git(["remote", "get-url", "origin"], repoRoot, signal);
      if (canonicalGitHubRemote(configuredRemote) !== expectedRemote) {
        throw new Error("Configured origin does not match the host-approved Sofia repository.");
      }
      const remoteRef = "refs/remotes/origin/" + branch;
      await git(["fetch", "--no-tags", "--", "origin", "refs/heads/" + branch + ":" + remoteRef], repoRoot, signal);
      const commit = await git(["rev-parse", "--verify", remoteRef + "^{commit}"], repoRoot, signal);
      if (!SHA_PATTERN.test(commit)) throw new Error("Fetched repair branch did not resolve to a valid commit SHA.");
      await git(["worktree", "add", "--detach", canonicalWorktree, commit], repoRoot, signal);
      registered = true;
      const actualRoot = await realpath(canonicalWorktree);
      assertContained(tempRoot, actualRoot);
      const actualCommit = await git(["rev-parse", "--verify", "HEAD"], actualRoot, signal);
      if (actualCommit !== commit) throw new Error("Disposable checkout commit did not match the fetched repair branch.");
      const status = await git(["status", "--porcelain", "--untracked-files=all"], actualRoot, signal);
      if (status) throw new Error("Disposable checkout was not clean before checks.");
      return { root: actualRoot, disposable: true, cleanup };
    } catch (error) {
      try { await cleanup(); } catch { /* Preserve provisioning failure. */ }
      throw error;
    }
  };
}
