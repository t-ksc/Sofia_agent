import {
  chooseRepositoryImprovementTask,
} from "./repository-task-discovery.js";
import type { BrainReasoner } from "../brain/types.js";
import { createSofiaAutonomyPlanner } from "./brain-planner.js";
import type {
  AutonomousDevelopmentAdapters,
  DevelopmentPlan,
  DraftPullRequest,
  ImprovementTask as Task,
  RepositoryChange,
  RepositorySnapshot,
  VerificationEvidence,
} from "./autonomous-development-coordinator.js";

export interface GitHubAutonomyAdapterOptions {
  /** GitHub owner/repository, for example "owner/sofia-agent". */
  repository: string;
  /** Fine-grained token with read access and pull-request write access. */
  token: string;
  /** Defaults to the repository's default branch. */
  baseBranch?: string;
  /** Inject Sofia's planner and isolated workspace implementation. */
  /** Supply either an existing planner callback or Sofia Brain reasoner. */
  plan?(task: Task, snapshot: RepositorySnapshot): Promise<DevelopmentPlan>;
  reasoner?: BrainReasoner;
  implement(plan: DevelopmentPlan, snapshot: RepositorySnapshot, attempt: number): Promise<RepositoryChange>;
  verify(plan: DevelopmentPlan, change: RepositoryChange): Promise<VerificationEvidence>;
  repair(plan: DevelopmentPlan, change: RepositoryChange, evidence: VerificationEvidence, attempt: number): Promise<RepositoryChange>;
  recordOutcome(input: Parameters<AutonomousDevelopmentAdapters["recordOutcome"]>[0]): Promise<void>;
  fetch?: typeof fetch;
}

interface GitHubPullRequest {
  title: string;
  html_url: string;
  number: number;
  head: { ref: string };
  draft: boolean;
}
interface GitHubCheckRun {
  name: string;
  html_url?: string;
  conclusion: string | null;
  status: string;
}
interface GitHubIssue {
  number: number;
  title: string;
  labels: Array<string | { name?: string }>;
  pull_request?: unknown;
}
interface GitHubRepository {
  default_branch: string;
  name: string;
  full_name: string;
  owner: { login: string };
}

/**
 * Connects the autonomy coordinator to GitHub's repository, checks, issues and
 * draft-PR APIs. Code generation and command execution remain injected so the
 * host can run them in its isolated workspace/sandbox rather than on Railway's
 * application filesystem. This adapter never merges or deploys.
 */
export function createGitHubAutonomousDevelopmentAdapters(
  options: GitHubAutonomyAdapterOptions,
): AutonomousDevelopmentAdapters {
  const [owner, name, ...extra] = options.repository.split("/");
  if (!owner || !name || extra.length || !options.token.trim()) {
    throw new Error("GitHub autonomy requires a valid owner/repository and token.");
  }
  if (options.plan && options.reasoner) {
    throw new Error("Configure either plan or reasoner, not both.");
  }
  const planTask = options.plan ?? (options.reasoner ? createSofiaAutonomyPlanner({ reasoner: options.reasoner }) : undefined);
  if (!planTask) throw new Error("GitHub autonomy requires a plan callback or Sofia Brain reasoner.");
  const request = options.fetch ?? fetch;
  const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const response = await request("https://api.github.com" + path, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: "Bearer " + options.token,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error("GitHub API " + response.status + " for " + path + ": " + body.slice(0, 1000));
    }
    return (body ? JSON.parse(body) : undefined) as T;
  };
  const root = "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(name);
  let observedBaseBranch = options.baseBranch;

  return {
    async observe(): Promise<RepositorySnapshot> {
      const repository = await api<GitHubRepository>(root);
      const baseBranch = options.baseBranch ?? repository.default_branch;
      observedBaseBranch = baseBranch;
      const [branch, pulls, issues] = await Promise.all([
        api<{ commit: { sha: string } }>(root + "/branches/" + encodeURIComponent(baseBranch)),
        api<GitHubPullRequest[]>(root + "/pulls?state=open&per_page=100"),
        api<GitHubIssue[]>(root + "/issues?state=open&per_page=100"),
      ]);
      const checks = await api<{ check_runs: GitHubCheckRun[] }>(
        root + "/commits/" + encodeURIComponent(branch.commit.sha) + "/check-runs?per_page=100",
      );
      return {
        repository: repository.full_name,
        baseBranch,
        baseSha: branch.commit.sha,
        openPullRequestTitles: pulls.map(pull => pull.title),
        failingChecks: checks.check_runs
          .filter(check => check.status === "completed" && ["failure", "timed_out", "cancelled", "action_required", "stale"].includes(check.conclusion ?? ""))
          .map(check => ({ name: check.name, ...(check.html_url ? { url: check.html_url } : {}) })),
        issues: issues
          .filter(issue => !issue.pull_request)
          .map(issue => ({
            id: String(issue.number),
            title: issue.title,
            labels: issue.labels.map(label => typeof label === "string" ? label : label.name ?? "").filter(Boolean),
          })),
      };
    },
    async chooseTask(snapshot) {
      return chooseRepositoryImprovementTask(snapshot);
    },
    plan: (task, snapshot) => planTask(task, snapshot),
    implement: options.implement,
    verify: options.verify,
    repair: options.repair,
    async publishDraft(plan, change, evidence): Promise<DraftPullRequest> {
      if (!evidence.passed || evidence.checks.length === 0 ||
          evidence.checks.some(check => check.exitCode !== 0) || evidence.evidenceIds.length === 0) {
        throw new Error("GitHub draft publication requires passing, non-empty verification evidence.");
      }
      if (!/^([a-f0-9]{40})$/i.test(change.baseSha) || !change.branch.trim()) {
        throw new Error("GitHub draft publication received an invalid base SHA or branch.");
      }
      const pull = await api<GitHubPullRequest>(root + "/pulls", {
        method: "POST",
        body: JSON.stringify({
          title: plan.title,
          head: change.branch,
          base: observedBaseBranch ?? options.baseBranch,
          body: [
            "## Sofia autonomous development proposal",
            "",
            plan.description,
            "",
            "## Acceptance criteria",
            ...plan.acceptanceCriteria.map(item => "- " + item),
            "",
            "## Verification evidence",
            ...evidence.checks.map(check => "- " + (check.exitCode === 0 ? "PASS" : "FAIL") + ": " + check.name + " — " + check.summary),
            "",
            "Evidence IDs: " + evidence.evidenceIds.join(", "),
            "",
            "This is an automatically prepared draft. It is not merged or deployed.",
          ].join("\n"),
            draft: true,
        }),
      });
      if (!pull.draft) throw new Error("GitHub did not create the requested draft pull request.");
      return { url: pull.html_url, number: pull.number, draft: true };
    },
    recordOutcome: options.recordOutcome,
  };
}

export type GitHubAutonomyTask = ImprovementTask;
