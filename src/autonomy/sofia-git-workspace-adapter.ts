import { createHash } from "node:crypto";
import { createSofiaAgentDependencies } from "../models/factory.js";
import type { AgentDependencies } from "../agent/types.js";
import type { BrainRunInput } from "../brain/types.js";
import type {
  DevelopmentPlan,
  RepositoryChange,
  VerificationEvidence,
} from "./autonomous-development-coordinator.js";
import {
  createIsolatedGitWorkspace,
  type IsolatedGitWorkspace,
  type IsolatedGitWorkspaceOptions,
} from "./isolated-git-workspace.js";

export interface SofiaGitWorkspaceAdapterOptions {
  repository: string;
  token: string;
  workspace?: Omit<IsolatedGitWorkspaceOptions, "repository" | "token">;
  maxBrainSteps?: number;
  /** Replace the standard Sofia dependency factory in deterministic tests or embedded hosts. */
  createDependencies?: (workspaceRoot: string) => AgentDependencies;
  /** Verification commands run in the pinned offline Docker sandbox. */
  verificationCommands?: Array<{ name: string; command: string; args: string[] }>;
  recordOutcome?: (input: Parameters<import("./autonomous-development-coordinator.js").AutonomousDevelopmentAdapters["recordOutcome"]>[0]) => Promise<void>;
}

const DEFAULT_VERIFICATION = [
  { name: "dependencies", command: "npm", args: ["ci", "--offline", "--ignore-scripts"] },
  { name: "typecheck", command: "npm", args: ["run", "typecheck"] },
  { name: "tests", command: "npm", args: ["test"] },
  { name: "build", command: "npm", args: ["run", "build"] },
];

/**
 * Connects the real Sofia Brain runtime to a disposable Git checkout.
 * One workspace is retained across implement/verify/repair and is removed by
 * recordOutcome, including failure paths. Checks execute in a pinned,
 * network-disabled container through IsolatedGitWorkspace.run().
 */
export function createSofiaGitWorkspaceAdapters(options: SofiaGitWorkspaceAdapterOptions) {
  const sessions = new Map<string, IsolatedGitWorkspace>();
  const createDependencies = options.createDependencies ?? createSofiaAgentDependencies;
  const verificationCommands = options.verificationCommands ?? DEFAULT_VERIFICATION;

  const getSession = (branch: string): IsolatedGitWorkspace => {
    const session = sessions.get(branch);
    if (!session) throw new Error("No active isolated Git workspace exists for branch " + branch + ".");
    return session;
  };

  const runBrain = async (
    plan: DevelopmentPlan,
    workspace: IsolatedGitWorkspace,
    attempt: number,
    signal?: AbortSignal,
    repairContext?: VerificationEvidence,
  ): Promise<RepositoryChange> => {
    const dependencies = createDependencies(workspace.root);
    try {
      if (!dependencies.brainFactory) throw new Error("Sofia Brain factory is unavailable for isolated workspace execution.");
      const brain = dependencies.brainFactory({
        ...(signal ? { signal } : {}),
        maxSteps: options.maxBrainSteps ?? 80,
      });
      const task = [
        "You are Sofia operating inside a disposable isolated Git worktree.",
        "Implement the following repository task using the available Brain tools.",
        "Do not deploy, merge, change credentials, or modify Git metadata.",
        "Only modify these paths: " + (plan.allowedPaths?.join(", ") || "paths strictly necessary for this task"),
        "Maximum changed files: " + (plan.budget?.maxFiles ?? 20),
        "Task: " + plan.title,
        "Description: " + plan.description,
        "Acceptance criteria:",
        ...plan.acceptanceCriteria.map(item => "- " + item),
        "Implementation plan:",
        ...plan.steps.map((step, index) => (index + 1) + ". " + step),
        "Rollback: " + plan.rollback,
        "Execution attempt: " + attempt,
        ...(repairContext ? [
          "Previous verification failed. Repair the implementation, do not hide or weaken tests.",
          "Verification results:",
          ...repairContext.checks.map(check => "- " + check.name + " (exit " + check.exitCode + "): " + check.summary),
        ] : []),
      ].join("\n");

      const input: BrainRunInput = {
        task,
        ...(signal ? { signal } : {}),
        rollbackOnFailure: true,
      };
      const report = await brain.run(input);
      if (!report.completed) {
        throw new Error("Sofia Brain did not complete isolated implementation: " + report.summary + " " + report.remainingRisks.join("; "));
      }
      const changedPaths = await workspace.changedPaths();
      const maxFiles = plan.budget?.maxFiles ?? 20;
      if (!changedPaths.length) throw new Error("Sofia Brain completed without producing a Git change.");
      if (changedPaths.length > maxFiles) throw new Error("Sofia Brain exceeded the task file budget.");
      if (plan.allowedPaths?.length && changedPaths.some(path =>
        !plan.allowedPaths!.some(allowed => path === allowed || path.startsWith(allowed.replace(/\/$/, "") + "/")),
      )) {
        throw new Error("Sofia Brain modified a file outside the task allowlist.");
      }
      await workspace.commit("Sofia: " + plan.title + (attempt ? " (repair " + attempt + ")" : ""));
      return {
        branch: workspace.branch,
        baseSha: workspace.baseSha,
        changedPaths: await workspace.changedPaths(),
        diffStat: await workspace.diffStat(),
      };
    } finally {
      await dependencies.closeBrowserProfiles?.();
    }
  };

  return {
    async implement(plan: DevelopmentPlan, snapshot: import("./autonomous-development-coordinator.js").RepositorySnapshot, attempt: number): Promise<RepositoryChange> {
      const workspace = await createIsolatedGitWorkspace(snapshot, plan.id, {
        repository: options.repository,
        token: options.token,
        ...options.workspace,
      });
      if (sessions.has(workspace.branch)) {
        await workspace.close();
        throw new Error("An isolated workspace already exists for this task branch.");
      }
      sessions.set(workspace.branch, workspace);
      try {
        return await runBrain(plan, workspace, attempt);
      } catch (error) {
        sessions.delete(workspace.branch);
        await workspace.close();
        throw error;
      }
    },
    async verify(plan: DevelopmentPlan, change: RepositoryChange): Promise<VerificationEvidence> {
      const workspace = getSession(change.branch);
      const checks: VerificationEvidence["checks"] = [];
      const evidenceIds: string[] = [];
      for (const command of verificationCommands) {
        let result: { stdout: string; stderr: string; code: number };
        try {
          result = await workspace.run(command.command, command.args);
        } catch (error) {
          result = { stdout: "", stderr: error instanceof Error ? error.message : String(error), code: 1 };
        }
        const summary = (result.stdout + "\n" + result.stderr).trim().slice(-1800) || (result.code === 0 ? "Command completed." : "Command failed.");
        checks.push({ name: command.name, exitCode: result.code, summary });
        evidenceIds.push(createHash("sha256").update([
          plan.id, change.baseSha, command.name, String(result.code), result.stdout, result.stderr,
        ].join("\n")).digest("hex"));
        if (result.code !== 0) break;
      }
      let passed = checks.length === verificationCommands.length && checks.every(check => check.exitCode === 0);
      if (passed) {
        try {
          await workspace.push();
        } catch (error) {
          passed = false;
          checks.push({ name: "publish-branch", exitCode: 1, summary: error instanceof Error ? error.message.slice(0, 1800) : String(error).slice(0, 1800) });
          evidenceIds.push(createHash("sha256").update("push-failure:" + change.branch + ":" + String(error)).digest("hex"));
        }
      }
      return { passed, checks, evidenceIds };
    },
    async repair(plan: DevelopmentPlan, change: RepositoryChange, evidence: VerificationEvidence, attempt: number): Promise<RepositoryChange> {
      const workspace = getSession(change.branch);
      return runBrain(plan, workspace, attempt, undefined, evidence);
    },
    async recordOutcome(input: Parameters<NonNullable<SofiaGitWorkspaceAdapterOptions["recordOutcome"]>>[0]): Promise<void> {
      try {
        await options.recordOutcome?.(input);
      } finally {
        if (input.branch) {
          const session = sessions.get(input.branch);
          sessions.delete(input.branch);
          await session?.close();
        }
      }
    },
    async closeAll(): Promise<void> {
      const active = [...sessions.values()];
      sessions.clear();
      await Promise.allSettled(active.map(session => session.close()));
    },
    get activeWorkspaceCount(): number {
      return sessions.size;
    },
  };
}
