import {
  createGitHubAutonomousDevelopmentHost,
} from "./github-execution-host.js";
import type {
  GitHubAutonomyAdapterOptions,
} from "./github-adapters.js";
import type {
  AutonomousDevelopmentPolicy,
  AutonomousCycleResult,
  type AutonomousDevelopmentAdapters,
} from "./autonomous-development-coordinator.js";
import {
  createSofiaGitWorkspaceAdapters,
  type SofiaGitWorkspaceAdapterOptions,
} from "./sofia-git-workspace-adapter.js";

export interface SofiaGitHubAutonomyHostOptions {
  /** GitHub repository, token, optional planner/reasoner and fetch implementation. */
  github: Omit<GitHubAutonomyAdapterOptions, "implement" | "verify" | "repair" | "recordOutcome">;
  policy: AutonomousDevelopmentPolicy;
  workspace?: Omit<SofiaGitWorkspaceAdapterOptions, "repository" | "token" | "recordOutcome">;
  runner?: import("./autonomous-development-runtime.js").AutonomousDevelopmentRuntimeOptions["runner"];
  recordOutcome?: AutonomousDevelopmentAdapters["recordOutcome"];
}

/**
 * Full composition root: GitHub observation + Sofia Brain planner + disposable
 * Git workspace + sandboxed verification + evidence-gated draft PR publishing.
 * The process owner must explicitly call start(); this factory never starts work.
 */
export function createSofiaGitHubAutonomyHost(options: SofiaGitHubAutonomyHostOptions) {
  const workspaces = createSofiaGitWorkspaceAdapters({
    repository: options.github.repository,
    token: options.github.token,
    ...options.workspace,
    ...(options.recordOutcome ? { recordOutcome: options.recordOutcome } : {}),
  });
  const plan = options.github.plan ?? (options.github.reasoner ? undefined : async (task: import("./autonomous-development-coordinator.js").ImprovementTask) => ({
    ...task,
    // The actual implementation plan is generated again by Sofia Brain inside
    // the isolated repository checkout, where repository context is available.
    steps: ["Inspect the repository in the isolated checkout, produce a minimal plan, implement and self-check the requested change."],
    rollback: "Discard the disposable task branch and workspace; the default branch remains unchanged.",
  }));
  const github: GitHubAutonomyAdapterOptions = {
    ...options.github,
    ...(plan ? { plan } : {}),
    implement: workspaces.implement,
    verify: workspaces.verify,
    repair: workspaces.repair,
    recordOutcome: workspaces.recordOutcome,
  };
  const host = createGitHubAutonomousDevelopmentHost({
    github,
    policy: options.policy,
    ...(options.runner ? { runner: options.runner } : {}),
  });

  return {
    get active(): boolean {
      return host.active;
    },
    start(): Promise<void> {
      return host.start();
    },
    async stop(): Promise<void> {
      try {
        await host.stop();
      } finally {
        await workspaces.closeAll();
      }
    },
    async runOnce(signal?: AbortSignal): Promise<AutonomousCycleResult> {
      try {
        return await host.runOnce(signal);
      } finally {
        // Coordinator outcomes normally close each session. This also covers
        // unexpected exceptions before its outcome callback can be recorded.
        if (workspaces.activeWorkspaceCount > 0) await workspaces.closeAll();
      }
    },
  };
}
