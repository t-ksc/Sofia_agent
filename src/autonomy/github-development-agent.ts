/**
 * Host-orchestrated GitHub development agent.
 *
 * The model proposes changes; host adapters own GitHub access, patch application,
 * test execution and evidence. This module never merges or deploys.
 */

export type GitHubDevelopmentStage =
  | "inspecting"
  | "analyzing"
  | "proposing"
  | "validating"
  | "awaiting-approval"
  | "branching"
  | "applying"
  | "checking"
  | "pull-request-opened"
  | "rejected"
  | "failed";

export interface GitHubDevelopmentEvidence {
  id: string;
  source: "host";
  summary: string;
}

export interface GitHubDevelopmentIssue {
  id: string;
  title: string;
  body: string;
  url: string;
  state: "open" | "closed";
}

export interface GitHubWorkflowFailure {
  runId: string;
  workflow: string;
  conclusion: string;
  url: string;
  failedJobs: Array<{ name: string; conclusion: string; logExcerpt?: string }>;
}

export interface GitHubDevelopmentFinding {
  objective: string;
  severity: "low" | "medium" | "high";
  evidence: GitHubDevelopmentEvidence[];
}

export interface GitHubDevelopmentPatch {
  summary: string;
  files: Array<{ path: string; content: string }>;
  evidenceIds: string[];
}

export interface GitHubDevelopmentResult {
  stage: GitHubDevelopmentStage;
  issueId: string;
  runId?: string;
  branch?: string;
  pullRequestUrl?: string;
  evidence: GitHubDevelopmentEvidence[];
  detail: string;
}

export interface GitHubDevelopmentAdapters {
  getIssue(issueId: string, signal: AbortSignal): Promise<GitHubDevelopmentIssue>;
  getWorkflowFailure(runId: string, signal: AbortSignal): Promise<GitHubWorkflowFailure>;
  analyze(
    input: { issue: GitHubDevelopmentIssue; failure?: GitHubWorkflowFailure },
    signal: AbortSignal,
  ): Promise<GitHubDevelopmentFinding>;
  propose(
    input: { issue: GitHubDevelopmentIssue; failure?: GitHubWorkflowFailure; finding: GitHubDevelopmentFinding },
    signal: AbortSignal,
  ): Promise<GitHubDevelopmentPatch>;
  validatePatch(
    patch: GitHubDevelopmentPatch,
    signal: AbortSignal,
  ): Promise<{ passed: boolean; evidence: GitHubDevelopmentEvidence[]; detail: string }>;
  authorizeHighRisk?(
    finding: GitHubDevelopmentFinding,
    patch: GitHubDevelopmentPatch,
    signal: AbortSignal,
  ): Promise<{ approved: boolean; evidence: GitHubDevelopmentEvidence[]; detail: string }>;
  createBranch(input: { issueId: string; branch: string }, signal: AbortSignal): Promise<GitHubDevelopmentEvidence[]>;
  applyPatch(
    input: { branch: string; patch: GitHubDevelopmentPatch },
    signal: AbortSignal,
  ): Promise<GitHubDevelopmentEvidence[]>;
  runChecks(
    input: { branch: string; issueId: string },
    signal: AbortSignal,
  ): Promise<{ passed: boolean; evidence: GitHubDevelopmentEvidence[]; detail: string }>;
  createPullRequest(input: {
    issue: GitHubDevelopmentIssue;
    branch: string;
    title: string;
    body: string;
  }, signal: AbortSignal): Promise<{ url: string; evidence: GitHubDevelopmentEvidence[] }>;
}

function trustedEvidence(value: unknown): value is GitHubDevelopmentEvidence[] {
  return Array.isArray(value) && value.length > 0 && value.every((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const evidence = item as Partial<GitHubDevelopmentEvidence>;
    return evidence.source === "host" &&
      typeof evidence.id === "string" && evidence.id.trim().length > 0 &&
      typeof evidence.summary === "string" && evidence.summary.trim().length > 0;
  });
}

function safePatch(patch: unknown): patch is GitHubDevelopmentPatch {
  if (!patch || typeof patch !== "object") return false;
  const value = patch as Partial<GitHubDevelopmentPatch>;
  if (typeof value.summary !== "string" || !value.summary.trim() ||
      !Array.isArray(value.files) || value.files.length === 0 ||
      value.files.length > 100 || !Array.isArray(value.evidenceIds) ||
      value.evidenceIds.length === 0) return false;

  const seen = new Set<string>();
  return value.files.every((file) => {
    if (!file || typeof file.path !== "string" || typeof file.content !== "string") return false;
    const path = file.path.replaceAll("\\", "/");
    if (!path || path.startsWith("/") || /^[a-z]:\//i.test(path) ||
        path.split("/").some((part) => part === ".." || part === "." || !part) ||
        /(^|\/)(\.env($|\.)|id_rsa|id_ed25519|credentials?\.json$)/i.test(path) ||
        /(^|\/)\.git(\/|$)/i.test(path) || seen.has(path)) return false;
    seen.add(path);
    return true;
  });
}

/**
 * Inspects one issue and/or failed workflow, then creates a verified PR on a
 * dedicated branch. It deliberately has no merge, push-to-main or deploy API.
 */
export async function runGitHubDevelopmentAgent(
  input: { issueId: string; runId?: string },
  adapters: GitHubDevelopmentAdapters,
  signal: AbortSignal,
): Promise<GitHubDevelopmentResult> {
  const evidence: GitHubDevelopmentEvidence[] = [];
  let branch: string | undefined;
  const fail = (stage: GitHubDevelopmentStage, detail: string): GitHubDevelopmentResult => ({
    stage, issueId: input.issueId, runId: input.runId, branch, evidence, detail,
  });

  try {
    if (!/^\d+$/.test(input.issueId) || (input.runId && !/^\d+$/.test(input.runId))) {
      return fail("rejected", "Issue and workflow run identifiers must be numeric GitHub IDs.");
    }
    if (signal.aborted) throw signal.reason ?? new Error("Aborted.");

    const issue = await adapters.getIssue(input.issueId, signal);
    if (issue.id !== input.issueId || issue.state !== "open" || !issue.title.trim() || !issue.url.startsWith("https://")) {
      return fail("rejected", "Issue is unavailable, closed, or failed host validation.");
    }

    const failure = input.runId ? await adapters.getWorkflowFailure(input.runId, signal) : undefined;
    if (failure && (failure.runId !== input.runId || !failure.url.startsWith("https://") ||
        !Array.isArray(failure.failedJobs))) {
      return fail("rejected", "Workflow failure did not pass host validation.");
    }

    const finding = await adapters.analyze({ issue, failure }, signal);
    if (!finding || !finding.objective.trim() ||
        !["low", "medium", "high"].includes(finding.severity) ||
        !trustedEvidence(finding.evidence)) {
      return fail("rejected", "Analysis lacks trusted host evidence.");
    }
    evidence.push(...finding.evidence);

    const patch = await adapters.propose({ issue, failure, finding }, signal);
    if (!safePatch(patch) ||
        !patch.evidenceIds.every((id) => finding.evidence.some((item) => item.id === id)) ||
        patch.files.reduce((total, file) => total + file.content.length, 0) > 1_000_000) {
      return fail("rejected", "Patch is unsafe or not grounded in the inspected evidence.");
    }

    const validation = await adapters.validatePatch(patch, signal);
    if (!trustedEvidence(validation.evidence)) {
      return fail("rejected", "Patch validation did not provide trusted host evidence.");
    }
    evidence.push(...validation.evidence);
    if (!validation.passed) return fail("rejected", validation.detail || "Patch validation failed.");

    const touchesProtectedSurface = patch.files.some((file) => {
      const normalizedPath = file.path.replaceAll("\\", "/");
      return normalizedPath.startsWith(".github/") ||
        ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "pyproject.toml"].includes(normalizedPath) ||
        normalizedPath.startsWith("rust/") || normalizedPath.startsWith("python/sofia_runtime/security/") ||
        normalizedPath.startsWith("src/security/");
    });
    if (finding.severity === "high" || touchesProtectedSurface) {
      if (!adapters.authorizeHighRisk) return fail("rejected", "High-risk patch requires explicit host approval.");
      const approval = await adapters.authorizeHighRisk(finding, patch, signal);
      if (!trustedEvidence(approval.evidence)) return fail("rejected", "High-risk approval lacks trusted host evidence.");
      evidence.push(...approval.evidence);
      if (!approval.approved) return fail("rejected", approval.detail || "High-risk patch was not approved.");
    }

    branch = `agent/issue-${input.issueId}-repair`;
    const branchEvidence = await adapters.createBranch({ issueId: input.issueId, branch }, signal);
    if (!trustedEvidence(branchEvidence)) return fail("failed", "Branch creation was not confirmed by host evidence.");
    evidence.push(...branchEvidence);

    const applyEvidence = await adapters.applyPatch({ branch, patch }, signal);
    if (!trustedEvidence(applyEvidence)) return fail("failed", "Patch application was not confirmed by host evidence.");
    evidence.push(...applyEvidence);

    const checks = await adapters.runChecks({ branch, issueId: input.issueId }, signal);
    if (!trustedEvidence(checks.evidence)) return fail("failed", "Checks did not provide trusted host evidence.");
    evidence.push(...checks.evidence);
    if (!checks.passed) return fail("failed", checks.detail || "Required checks failed; no pull request was opened.");

    const pullRequest = await adapters.createPullRequest({
      issue,
      branch,
      title: `fix: ${issue.title.slice(0, 60)}`,
      body: [
        `Closes #${issue.id}`,
        "",
        "## Sofia Development Agent",
        patch.summary,
        "",
        "## Validation",
        checks.detail,
        "",
        "This PR was opened by Sofia after host-side patch validation and required checks.",
        "It has not been merged or deployed.",
      ].join("\n"),
    }, signal);
    if (!pullRequest.url.startsWith("https://") || !trustedEvidence(pullRequest.evidence)) {
      return fail("failed", "Pull request creation was not confirmed by trusted host evidence.");
    }
    evidence.push(...pullRequest.evidence);
    return {
      stage: "pull-request-opened", issueId: input.issueId, runId: input.runId,
      branch, pullRequestUrl: pullRequest.url, evidence,
      detail: "Verified patch was published as a pull request; merge and deployment remain host-controlled.",
    };
  } catch (error) {
    return fail("failed", error instanceof Error ? error.message : "GitHub development cycle failed.");
  }
}
