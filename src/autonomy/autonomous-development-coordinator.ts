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
  acceptanceCriteria: string[];
  /** Optional path allowlist supplied by repository task discovery or the planner. */
  allowedPaths?: string[];
  /** Per-task execution budget; repair attempts default to three when omitted. */
  budget?: { maxFiles?: number; maxRepairAttempts?: number };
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
  requireDraftPullRequest: true;
  allowMerge: false;
  allowProductionDeploy: false;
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
      if (!task.id.trim() || !task.title.trim() || !task.acceptanceCriteria.length || task.acceptanceCriteria.some(item => !item.trim())) {
        await outcome("blocked", "Task metadata or acceptance criteria are invalid.");
        return { cycleId, status: "blocked", task, reason: "Invalid task metadata." };
      }
      const maxFiles = task.budget?.maxFiles ?? 20;
      const maxRepairAttempts = task.budget?.maxRepairAttempts ?? 3;
      if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || !Number.isSafeInteger(maxRepairAttempts) || maxRepairAttempts < 0) {
        await outcome("blocked", "Task execution budget is invalid.");
        return { cycleId, status: "blocked", task, reason: "Invalid task execution budget." };
      }
      if (task.allowedPaths?.some(path => !isSafeRepositoryPath(path))) {
        await outcome("blocked", "Task contains an unsafe allowed path.");
        return { cycleId, status: "blocked", task, reason: "Unsafe task path allowlist." };
      }
      const plan = await this.adapters.plan(task, snapshot);
      if (plan.id !== task.id) {
        await outcome("blocked", "Planner changed task identity.");
        return { cycleId, status: "blocked", task, reason: "Plan identity mismatch." };
      }
      checkCancelled();
      change = await this.adapters.implement(plan, snapshot, 0);
      const validateChange = (candidate: RepositoryChange): string | undefined => {
        if (candidate.baseSha !== snapshot!.baseSha) return "Repository change was based on a stale snapshot.";
        if (!candidate.branch.trim() || candidate.changedPaths.length === 0 || candidate.changedPaths.length > maxFiles) return "Repository change exceeded its file or branch budget.";
        if (candidate.changedPaths.some(path => !isSafeRepositoryPath(path))) return "Repository change contains an unsafe path.";
        if (task!.allowedPaths?.length && candidate.changedPaths.some(path => !task!.allowedPaths!.some(allowed => path === allowed || path.startsWith(allowed.replace(/\\/$/, "") + "/")))) return "Repository change modified a path outside the task allowlist.";
        return undefined;
      };
      const initialChangeError = validateChange(change);
      if (initialChangeError) {
        await outcome("blocked", initialChangeError);
        return { cycleId, status: "blocked", task, change, reason: initialChangeError };
      }
      if (change.baseSha !== snapshot.baseSha) {
        await outcome("blocked", "Repository change was based on a stale snapshot.");
        return { cycleId, status: "blocked", task, change, reason: "Stale base commit." };
      }
      let verified = false;
      for (let attempt = 0; attempt <= maxRepairAttempts; attempt += 1) {
        checkCancelled();
        evidence = await this.adapters.verify(plan, change);
        verified = evidence.passed && evidence.checks.length > 0 &&
          evidence.checks.every(check => check.exitCode === 0) && evidence.evidenceIds.length > 0;
        if (verified) break;
        if (attempt === maxRepairAttempts) break;
        change = await this.adapters.repair(plan, change, evidence, attempt + 1);
        const repairError = validateChange(change);
        if (repairError) {
          await outcome("blocked", repairError);
          return { cycleId, status: "blocked", task, change, evidence, reason: repairError };
        }
      }
      checkCancelled();
      if (!verified || !evidence?.passed || evidence.checks.some(check => check.exitCode !== 0) || evidence.evidenceIds.length === 0) {
        const reason = "Verification did not pass within the task repair budget (" + maxRepairAttempts + " repairs).";
        await outcome("blocked", reason);
        return { cycleId, status: "blocked", task, change, evidence, reason };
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

/** Reject traversal, absolute paths, Git internals, dependency trees and secret files. */
function isSafeRepositoryPath(value: string): boolean {
  if (!value.trim() || value.includes("\\\\") || value.startsWith("/") || /^[a-zA-Z]:/.test(value)) return false;
  const segments = value.split("/");
  if (segments.some(segment => !segment || segment === "." || segment === ".." || segment.toLowerCase() === ".git" || segment.toLowerCase() === "node_modules")) return false;
  return !segments.some(segment => /^(?:\\.env(?:\\..*)?|id_(?:rsa|ed25519)|credentials(?:\\.json)?|secrets?(?:\\.json|\\.ya?ml)?|.*\\.(?:pem|key|p12|pfx))$/i.test(segment));
}
