import { runGitHubDevelopmentAgent } from "./github-development-agent.js";
import type {
  GitHubDevelopmentAdapters,
  GitHubDevelopmentEvidence,
  GitHubDevelopmentFinding,
  GitHubDevelopmentIssue,
  GitHubDevelopmentPatch,
  GitHubDevelopmentResult,
  GitHubWorkflowFailure,
} from "./github-development-agent.js";
import { createGitHubDevelopmentRestAdapters, type GitHubDevelopmentRestOptions } from "./github-development-rest.js";
import { createGitHubDevelopmentCheckRunner } from "./github-development-sandbox.js";
import { createGitHubDevelopmentWorktreeResolver, type GitHubDevelopmentWorktreeOptions } from "./github-development-worktree.js";
import type { Sandbox } from "../sandbox.js";

export interface GitHubDevelopmentRuntimeOptions {
  github: GitHubDevelopmentRestOptions;
  worktree: GitHubDevelopmentWorktreeOptions;
  sandbox: Sandbox;
  analyze(input: { issue: GitHubDevelopmentIssue; failure?: GitHubWorkflowFailure }, signal: AbortSignal): Promise<GitHubDevelopmentFinding>;
  propose(input: { issue: GitHubDevelopmentIssue; failure?: GitHubWorkflowFailure; finding: GitHubDevelopmentFinding }, signal: AbortSignal): Promise<GitHubDevelopmentPatch>;
  validatePatch(patch: GitHubDevelopmentPatch, signal: AbortSignal): Promise<{ passed: boolean; evidence: GitHubDevelopmentEvidence[]; detail: string }>;
  /** Must be a host-controlled approval UI/workflow, not a model self-approval. */
  authorizeHighRisk?: GitHubDevelopmentAdapters["authorizeHighRisk"];
  checkTimeoutMs?: number;
  maxOutputBytes?: number;
}

/**
 * Composes the host-only GitHub REST, disposable worktree, and isolated check
 * adapters into one executable development cycle. The caller supplies model
 * reasoning and host approval; no credentials or merge/deploy actions enter
 * the model-facing contract.
 */
export function createGitHubDevelopmentRuntime(options: GitHubDevelopmentRuntimeOptions) {
  if (options.sandbox.isolation !== "container") {
    throw new Error("GitHub development runtime requires a container-isolated Sandbox.");
  }
  const github = createGitHubDevelopmentRestAdapters(options.github);
  const resolveWorkspace = createGitHubDevelopmentWorktreeResolver(options.worktree);
  const runChecks = createGitHubDevelopmentCheckRunner({
    sandbox: options.sandbox,
    resolveWorkspace,
    timeoutMs: options.checkTimeoutMs,
    maxOutputBytes: options.maxOutputBytes,
  });
  const adapters: GitHubDevelopmentAdapters = {
    ...github,
    analyze: options.analyze,
    propose: options.propose,
    validatePatch: options.validatePatch,
    ...(options.authorizeHighRisk ? { authorizeHighRisk: options.authorizeHighRisk } : {}),
    runChecks,
  };
  return {
    run(input: { issueId: string; runId?: string }, signal: AbortSignal): Promise<GitHubDevelopmentResult> {
      return runGitHubDevelopmentAgent(input, adapters, signal);
    },
  };
}
