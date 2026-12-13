import {
  AutonomousDevelopmentRuntime,
  type AutonomousDevelopmentRuntimeOptions,
} from "./autonomous-development-runtime.js";
import {
  createGitHubAutonomousDevelopmentAdapters,
  type GitHubAutonomyAdapterOptions,
} from "./github-adapters.js";
import type {
  AutonomousDevelopmentPolicy,
  AutonomousCycleResult,
} from "./autonomous-development-coordinator.js";

/** Configuration needed to assemble a complete host-owned GitHub autonomy runtime. */
export interface GitHubAutonomousDevelopmentHostOptions {
  github: GitHubAutonomyAdapterOptions;
  policy: AutonomousDevelopmentPolicy;
  runner?: AutonomousDevelopmentRuntimeOptions["runner"];
}

/**
 * Composition root for Sofia's autonomous GitHub development loop.
 *
 * The embedding process explicitly calls start(); importing or constructing this
 * host never starts background work. Planner and isolated workspace callbacks are
 * supplied by the application, while this host wires them to GitHub observation
 * and draft-PR publication. Merge and production deployment remain unavailable.
 */
export function createGitHubAutonomousDevelopmentHost(
  options: GitHubAutonomousDevelopmentHostOptions,
) {
  if (options.policy.allowMerge || options.policy.allowProductionDeploy ||
      options.policy.requireDraftPullRequest !== true) {
    throw new Error("GitHub autonomy host only supports verified draft PRs; merge and production deployment are disabled.");
  }
  const adapters = createGitHubAutonomousDevelopmentAdapters(options.github);
  const runtime = new AutonomousDevelopmentRuntime({
    adapters,
    policy: options.policy,
    ...(options.runner ? { runner: options.runner } : {}),
  });

  return {
    get active(): boolean {
      return runtime.active;
    },
    start(): Promise<void> {
      return runtime.start();
    },
    stop(): Promise<void> {
      return runtime.stop();
    },
    runOnce(signal?: AbortSignal): Promise<AutonomousCycleResult> {
      return runtime.runOnce(signal);
    },
  };
}
