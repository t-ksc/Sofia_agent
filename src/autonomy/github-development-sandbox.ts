import { randomUUID } from "node:crypto";
import type { Sandbox } from "../sandbox.js";
import type { GitHubDevelopmentEvidence } from "./github-development-agent.js";

export interface GitHubDevelopmentWorkspace {
  /** A disposable checkout for this exact agent branch, never the main checkout. */
  root: string;
  /** Must be true only after the host verifies the checkout's branch and isolation. */
  disposable: true;
}

export interface GitHubDevelopmentCheckRunnerOptions {
  sandbox: Sandbox;
  resolveWorkspace(branch: string, signal: AbortSignal): Promise<GitHubDevelopmentWorkspace>;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

/**
 * Runs the repository's required checks inside a network-disabled container.
 * The host owns disposable-checkout creation and branch verification. This
 * helper intentionally refuses ProcessSandbox/PolicySandbox and never returns
 * raw command output, which could contain credentials or private source.
 */
export function createGitHubDevelopmentCheckRunner(options: GitHubDevelopmentCheckRunnerOptions) {
  return async (
    input: { branch: string; issueId: string },
    signal: AbortSignal,
  ): Promise<{ passed: boolean; evidence: GitHubDevelopmentEvidence[]; detail: string }> => {
    if (options.sandbox.isolation !== "container") {
      return { passed: false, evidence: [], detail: "GitHub repair checks require container isolation." };
    }
    if (!/^agent\/issue-\d+-repair$/.test(input.branch) || !/^\d+$/.test(input.issueId)) {
      return { passed: false, evidence: [], detail: "Invalid agent branch or issue identifier." };
    }
    if (signal.aborted) {
      return { passed: false, evidence: [], detail: "Checks were cancelled before workspace resolution." };
    }

    const workspace = await options.resolveWorkspace(input.branch, signal);
    if (!workspace || workspace.disposable !== true || typeof workspace.root !== "string" || !workspace.root.trim()) {
      return { passed: false, evidence: [], detail: "Host did not provide a verified disposable checkout." };
    }

    const commands = [
      ["typecheck", ["run", "typecheck"]],
      ["tests", ["test"]],
      ["build", ["run", "build"]],
    ] as const;
    const evidence: GitHubDevelopmentEvidence[] = [];
    for (const [label, args] of commands) {
      if (signal.aborted) {
        return { passed: false, evidence, detail: `Checks cancelled before ${label}.` };
      }
      let result: { code: number };
      try {
        result = await options.sandbox.run(
          "npm",
          [...args],
          {
            workspaceRoot: workspace.root,
            timeoutMs: options.timeoutMs ?? 120_000,
            maxOutputBytes: options.maxOutputBytes ?? 32_768,
            allowNetwork: false,
          },
          signal,
        );
      } catch {
        return {
          passed: false,
          evidence,
          detail: `Isolated ${label} execution failed or was interrupted; no PR may be opened.`,
        };
      }
      evidence.push({
        id: `github-check-${label}-${randomUUID()}`,
        source: "host",
        summary: `${label} exited with code ${result.code} in a network-disabled container.`,
      });
      if (result.code !== 0) {
        return { passed: false, evidence, detail: `Required check failed: ${label} (exit ${result.code}).` };
      }
    }
    return {
      passed: true,
      evidence,
      detail: "typecheck, tests, and build passed in a network-disabled container.",
    };
  };
}
