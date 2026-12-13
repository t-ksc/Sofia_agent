import { randomUUID } from "node:crypto";

export type AutonomousCycleStatus =
  | "queued" | "observing" | "planning" | "implementing" | "verifying"
  | "repairing" | "publishing" | "completed" | "blocked" | "failed" | "cancelled";

export interface RepositorySnapshot {
  repository: string;
  baseBranch: string;
  baseSha: string;
  openPullRequestTitles: string[];
  failingChecks: Array<{ name: string; url?: string }>;
  issues: Array<{ id: string; title: string; labels: string[] }>;
}
export interface ImprovementTask {
  id: string;
  title: string;
  description: string;
  risk: "low" | "medium" | "high";
  allowedPaths: string[];
  acceptanceCriteria: string[];
  budget: { maxFiles: number; maxRepairAttempts: number; timeoutMs: number };
}
export interface DevelopmentPlan extends ImprovementTask {
  steps: string[];
  rollback: string;
}
export interface RepositoryChange {
  branch: string;
  baseSha: string;
  changedPaths: string[];
  diffStat: string;
}
export interface VerificationEvidence {
  passed: boolean;
  checks: Array<{ name: string; exitCode: number; summary: string }>;
  evidenceIds: string[];
}
export interface DraftPullRequest {
  url: string;
  number: number;
  draft: boolean;
}
export interface AutonomousDevelopmentAdapters {
  observe(): Promise<RepositorySnapshot>;
  chooseTask(snapshot: RepositorySnapshot): Promise<ImprovementTask | null>;
  plan(task: ImprovementTask, snapshot: RepositorySnapshot): Promise<DevelopmentPlan>;
  implement(plan: DevelopmentPlan, snapshot: RepositorySnapshot, attempt: number): Promise<RepositoryChange>;
  verify(plan: DevelopmentPlan, change: RepositoryChange): Promise<VerificationEvidence>;
  repair(plan: DevelopmentPlan, change: RepositoryChange, evidence: VerificationEvidence, attempt: number): Promise<RepositoryChange>;
  publishDraft(plan: DevelopmentPlan, change: RepositoryChange, evidence: VerificationEvidence): Promise<DraftPullRequest>;
  recordOutcome(input: {
    cycleId: string; taskId: string; status: "completed" | "blocked" | "failed";
    baseSha: string; branch?: string; evidence?: VerificationEvidence; pullRequest?: DraftPullRequest; reason?: string;
  }): Promise<void>;
}
export interface AutonomousDevelopmentPolicy {
  enabled: boolean;
  maxRepairAttempts: number;
  maxFilesChanged: number;
  allowedRisk: "low" | "medium" | "high";
  requireDraftPullRequest: true;
  allowMerge: false;
  allowProductionDeploy: false;
}

const MAX_TASK_TIMEOUT_MS = 10 * 60 * 1000;

function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes(":")) return false;
  const segments = path.split("/");
  return segments.every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

function withinTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label + " exceeded task timeout.")), timeoutMs);
    operation.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

function validTaskBudget(task: ImprovementTask): boolean {
  const { maxFiles, maxRepairAttempts, timeoutMs } = task.budget;
  return Number.isInteger(maxFiles) && maxFiles > 0 &&
    Number.isInteger(maxRepairAttempts) && maxRepairAttempts >= 0 &&
    Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TASK_TIMEOUT_MS;
}

export interface AutonomousCycleResult {
  cycleId: string;
  status: "completed" | "blocked" | "failed";
  task?: ImprovementTask;
  change?: RepositoryChange;
  evidence?: VerificationEvidence;
  pullRequest?: DraftPullRequest;
  reason?: string;
}

/**
 * Executes one bounded repository-improvement cycle via injected repository adapters.
 * It intentionally has no GitHub credentials, shell execution, merge, or deployment
 * capability. The host must provide isolated repository execution and evidence-producing checks.
 */
export class AutonomousDevelopmentCoordinator {
  constructor(
    private readonly adapters: AutonomousDevelopmentAdapters,
    private readonly policy: AutonomousDevelopmentPolicy,
  ) {}

  async runOnce(signal?: AbortSignal): Promise<AutonomousCycleResult> {
    const cycleId = randomUUID();
    let snapshot: RepositorySnapshot | undefined;
    let task: ImprovementTask | undefined;
    let change: RepositoryChange | undefined;
    let evidence: VerificationEvidence | undefined;
    let pullRequest: DraftPullRequest | undefined;
    const checkCancelled = () => {
      if (signal?.aborted) throw new Error("Autonomous development cycle cancelled.");
    };
    const outcome = async (status: "completed" | "blocked" | "failed", reason?: string) => {
      await this.adapters.recordOutcome({
        cycleId, taskId: task?.id ?? "none", status, baseSha: snapshot?.baseSha ?? "unknown",
        ...(change ? { branch: change.branch } : {}),
        ...(evidence ? { evidence } : {}),
        ...(pullRequest ? { pullRequest } : {}),
        ...(reason ? { reason: reason.slice(0, 2000) } : {}),
      });
    };

    if (!this.policy.enabled) return { cycleId, status: "blocked", reason: "Autonomous development feature flag is disabled." };
    if (this.policy.allowMerge || this.policy.allowProductionDeploy || this.policy.requireDraftPullRequest !== true) {
      return { cycleId, status: "blocked", reason: "Initial autonomy policy only permits draft PR publication; merge/deploy is prohibited." };
    }
    try {
      checkCancelled();
      snapshot = await this.adapters.observe();
      if (!snapshot.repository.trim() || !snapshot.baseBranch.trim() || !/^[a-f0-9]{40}$/i.test(snapshot.baseSha)) {
        throw new Error("Repository observer returned an invalid identity or base commit SHA.");
      }
      checkCancelled();
      task = await this.adapters.chooseTask(snapshot);
      if (!task) {
        await outcome("blocked", "No eligible improvement task was found.");
        return { cycleId, status: "blocked", reason: "No eligible task." };
      }
      if (task.risk === "high" || ["low", "medium", "high"].indexOf(task.risk) > ["low", "medium", "high"].indexOf(this.policy.allowedRisk)) {
        await outcome("blocked", "Task risk exceeds the configured autonomy policy.");
        return { cycleId, status: "blocked", task, reason: "Task risk exceeds policy." };
      }
      if (!task.allowedPaths.length || task.allowedPaths.some(path => !isSafeRelativePath(path)) || !validTaskBudget(task) ||
          !task.id.trim() || !task.title.trim() || !task.acceptanceCriteria.length || task.acceptanceCriteria.some(item => !item.trim())) {
        await outcome("blocked", "Task path allowlist is empty or unsafe.");
        return { cycleId, status: "blocked", task, reason: "Unsafe path allowlist." };
      }
      const plan = await withinTimeout(this.adapters.plan(task, snapshot), task.budget.timeoutMs, "Planning");
      if (plan.id !== task.id || plan.allowedPaths.some(path => !task!.allowedPaths.includes(path))) {
        await outcome("blocked", "Planner attempted to expand task identity or path scope.");
        return { cycleId, status: "blocked", task, reason: "Plan exceeded task scope." };
      }
      checkCancelled();
      change = await withinTimeout(this.adapters.implement(plan, snapshot, 0), task.budget.timeoutMs, "Implementation");
      if (change.baseSha !== snapshot.baseSha || change.changedPaths.length > Math.min(task.budget.maxFiles, this.policy.maxFilesChanged) ||
          new Set(change.changedPaths).size !== change.changedPaths.length || change.changedPaths.some(path => !isSafeRelativePath(path) || !task!.allowedPaths.some(allowed => path === allowed || path.startsWith(allowed.endsWith("/") ? allowed : allowed + "/")))) {
        await outcome("blocked", "Repository changes violate base SHA, file budget, or path allowlist.");
        return { cycleId, status: "blocked", task, change, reason: "Repository changes exceeded policy." };
      }
      const retries = Math.min(task.budget.maxRepairAttempts, this.policy.maxRepairAttempts, 3);
      for (let attempt = 0; attempt <= retries; attempt += 1) {
        checkCancelled();
        evidence = await withinTimeout(this.adapters.verify(plan, change), task.budget.timeoutMs, "Verification");
        if (evidence.passed && evidence.checks.length > 0 &&
            evidence.checks.every(check => check.exitCode === 0) && evidence.evidenceIds.length > 0) break;
        if (attempt === retries) {
          await outcome("blocked", "Verification did not pass within the bounded repair budget.");
          return { cycleId, status: "blocked", task, change, evidence, reason: "Verification failed; PR not published." };
        }
        change = await withinTimeout(this.adapters.repair(plan, change, evidence, attempt + 1), task.budget.timeoutMs, "Repair");
        if (change.baseSha !== snapshot.baseSha || change.changedPaths.length > Math.min(task.budget.maxFiles, this.policy.maxFilesChanged) ||
            new Set(change.changedPaths).size !== change.changedPaths.length || change.changedPaths.some(path => !isSafeRelativePath(path) || !task!.allowedPaths.some(allowed => path === allowed || path.startsWith(allowed.endsWith("/") ? allowed : allowed + "/")))) {
          await outcome("blocked", "Repair exceeded the original task scope.");
          return { cycleId, status: "blocked", task, change, evidence, reason: "Repair exceeded policy." };
        }
      }
      checkCancelled();
      if (!evidence?.passed || evidence.checks.some(check => check.exitCode !== 0) || evidence.evidenceIds.length === 0) {
        await outcome("blocked", "Evidence was insufficient for publication.");
        return { cycleId, status: "blocked", task, change, evidence, reason: "Evidence insufficient." };
      }
      pullRequest = await this.adapters.publishDraft(plan, change, evidence);
      if (!pullRequest.draft || !pullRequest.url.trim() || pullRequest.number < 1) {
        await outcome("blocked", "Publisher did not return a valid draft PR.");
        return { cycleId, status: "blocked", task, change, evidence, pullRequest, reason: "Draft PR invariant failed." };
      }
      await outcome("completed");
      return { cycleId, status: "completed", task, change, evidence, pullRequest };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const status = signal?.aborted ? "cancelled" : "failed";
      await this.adapters.recordOutcome({
        cycleId, taskId: task?.id ?? "none", status: "failed", baseSha: snapshot?.baseSha ?? "unknown",
        ...(change ? { branch: change.branch } : {}), ...(evidence ? { evidence } : {}),
        ...(pullRequest ? { pullRequest } : {}), reason: status + ": " + reason.slice(0, 2000),
      }).catch(() => undefined);
      return { cycleId, status: "failed", ...(task ? { task } : {}), ...(change ? { change } : {}),
        ...(evidence ? { evidence } : {}), reason: status + ": " + reason };
    }
  }
}
