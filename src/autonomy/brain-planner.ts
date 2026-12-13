import type { BrainReasoner } from "../brain/types.js";
import type {
  DevelopmentPlan,
  ImprovementTask,
  RepositorySnapshot,
} from "./autonomous-development-coordinator.js";

export interface SofiaAutonomyPlannerOptions {
  reasoner: BrainReasoner;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  maxSteps?: number;
}

/**
 * Adapts Sofia's existing BrainReasoner to the repository-autonomy planner.
 * It only produces a bounded plan; it cannot read/write files, run commands,
 * publish PRs, merge, or deploy.
 */
export function createSofiaAutonomyPlanner(options: SofiaAutonomyPlannerOptions) {
  const maxContextTokens = options.maxContextTokens ?? 4_000;
  const maxOutputTokens = options.maxOutputTokens ?? 1_200;
  const maxSteps = options.maxSteps ?? 12;

  for (const [name, value] of Object.entries({ maxContextTokens, maxOutputTokens, maxSteps })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(name + " must be a positive safe integer.");
    }
  }

  return async function plan(
    task: ImprovementTask,
    snapshot: RepositorySnapshot,
    signal?: AbortSignal,
  ): Promise<DevelopmentPlan> {
    const controller = signal ? undefined : new AbortController();
    const activeSignal = signal ?? controller!.signal;
    activeSignal.throwIfAborted();

    const request = [
      "You are Sofia's repository engineering planner.",
      "Return only one JSON object with exactly these fields: steps (array of concise strings), rollback (string).",
      "Create a small, reversible implementation plan. Do not claim files were changed or tests were run.",
      "Respect the task allowedPaths and file budget. Never propose changing secrets, credentials, .git, node_modules, deployment settings, or unrelated files.",
      "Do not propose merging or production deployment.",
      "Task:",
      JSON.stringify({
        id: task.id,
        title: task.title,
        description: task.description,
        risk: task.risk,
        acceptanceCriteria: task.acceptanceCriteria,
        allowedPaths: task.allowedPaths ?? [],
        budget: task.budget ?? {},
      }),
      "Repository observation:",
      JSON.stringify({
        repository: snapshot.repository,
        baseBranch: snapshot.baseBranch,
        baseSha: snapshot.baseSha,
        openPullRequestTitles: snapshot.openPullRequestTitles.slice(0, 30),
        failingChecks: snapshot.failingChecks.slice(0, 20),
        issues: snapshot.issues.slice(0, 20),
      }),
      "Plan steps must be ordered and executable by an isolated implementation adapter.",
      "Maximum steps: " + maxSteps,
    ].join("\n\n");

    const prepared = await options.reasoner.prepare(request, {
      signal: activeSignal,
      maxContextTokens,
    });
    activeSignal.throwIfAborted();
    const result = await prepared.invoke({
      signal: activeSignal,
      maxOutputTokens,
    });
    activeSignal.throwIfAborted();

    const value = normalizeJson(result.value);
    if (!Array.isArray(value.steps) || value.steps.length === 0 || value.steps.length > maxSteps) {
      throw new Error("Sofia Brain planner returned an invalid steps array.");
    }
    const steps = value.steps.map((step, index) => {
      if (typeof step !== "string" || !step.trim() || step.length > 500) {
        throw new Error("Sofia Brain planner returned an invalid step at index " + index + ".");
      }
      return step.trim();
    });
    if (typeof value.rollback !== "string" || !value.rollback.trim() || value.rollback.length > 1_000) {
      throw new Error("Sofia Brain planner returned an invalid rollback instruction.");
    }

    return {
      ...task,
      steps,
      rollback: value.rollback.trim(),
    };
  };
}

function normalizeJson(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    const trimmed = value.trim().replace(/^\u0060\u0060\u0060(?:json)?\s*/i, "").replace(/\s*\u0060\u0060\u0060$/, "");
    try {
      value = JSON.parse(trimmed) as unknown;
    } catch {
      throw new Error("Sofia Brain planner did not return valid JSON.");
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Sofia Brain planner returned a non-object plan.");
  }
  return value as Record<string, unknown>;
}
