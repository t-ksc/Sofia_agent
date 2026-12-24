import { randomUUID } from "node:crypto";
import type { Sandbox } from "../sandbox.js";
import type { GitHubDevelopmentEvidence } from "./github-development-agent.js";

export interface GitHubDevelopmentWorkspace {
  root: string;
  disposable: true;
  cleanup(): Promise<void>;
}
export interface GitHubDevelopmentCheckRunnerOptions {
  sandbox: Sandbox;
  resolveWorkspace(branch: string, signal: AbortSignal): Promise<GitHubDevelopmentWorkspace>;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export function createGitHubDevelopmentCheckRunner(options: GitHubDevelopmentCheckRunnerOptions) {
  return async (input: { branch: string; issueId: string }, signal: AbortSignal):
    Promise<{ passed: boolean; evidence: GitHubDevelopmentEvidence[]; detail: string }> => {
    if (options.sandbox.isolation !== "container")
      return { passed: false, evidence: [], detail: "GitHub repair checks require container isolation." };
    if (!/^agent\\/issue-\\d+-repair$/.test(input.branch) || !/^\\d+$/.test(input.issueId) ||
        input.branch !== "agent/issue-" + input.issueId + "-repair")
      return { passed: false, evidence: [], detail: "Invalid agent branch or issue identifier." };
    if (signal.aborted)
      return { passed: false, evidence: [], detail: "Checks were cancelled before workspace resolution." };

    let workspace: GitHubDevelopmentWorkspace;
    try { workspace = await options.resolveWorkspace(input.branch, signal); }
    catch { return { passed: false, evidence: [], detail: "Host could not provision a disposable checkout." }; }
    if (!workspace || workspace.disposable !== true || typeof workspace.root !== "string" ||
        !workspace.root.trim() || typeof workspace.cleanup !== "function")
      return { passed: false, evidence: [], detail: "Host did not provide a verified disposable checkout with cleanup." };

    const evidence: GitHubDevelopmentEvidence[] = [];
    let passed = false;
    let detail = "Required checks did not complete.";
    try {
      const commands = [["typecheck", ["run", "typecheck"]], ["tests", ["test"]], ["build", ["run", "build"]]] as const;
      for (const [label, args] of commands) {
        if (signal.aborted) { detail = `Checks cancelled before ${label}.`; return { passed: false, evidence, detail }; }
        let result: { code: number };
        try {
          result = await options.sandbox.run("npm", [...args], {
            workspaceRoot: workspace.root, timeoutMs: options.timeoutMs ?? 120_000,
            maxOutputBytes: options.maxOutputBytes ?? 32_768, allowNetwork: false,
          }, signal);
        } catch {
          detail = `Isolated ${label} execution failed or was interrupted; no PR may be opened.`;
          return { passed: false, evidence, detail };
        }
        evidence.push({
          id: `github-check-${label}-${randomUUID()}`, source: "host",
          summary: `${label} exited with code ${result.code} in a network-disabled container.`,
        });
        if (result.code !== 0) { detail = `Required check failed: ${label} (exit ${result.code}).`; return { passed: false, evidence, detail }; }
      }
      passed = true;
      detail = "typecheck, tests, and build passed in a network-disabled container.";
    } finally {
      try { await workspace.cleanup(); }
      catch { passed = false; detail = "Disposable checkout cleanup failed; no PR may be opened."; }
    }
    return { passed, evidence, detail };
  };
}
