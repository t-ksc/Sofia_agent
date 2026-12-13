import type { ImprovementTask, RepositorySnapshot } from "./autonomous-development-coordinator.js";

export interface RepositoryImprovementCandidate {
  id: string;
  title: string;
  description: string;
  acceptanceCriteria: string[];
  source: "failing-check" | "issue";
}

/**
 * Derives actionable development candidates from the coordinator's repository
 * observation. This is a deterministic discovery layer; an LLM planner may
 * enrich the selected task later, but does not need to invent source evidence.
 */
export function discoverRepositoryImprovementCandidates(
  snapshot: RepositorySnapshot,
): RepositoryImprovementCandidate[] {
  const candidates: RepositoryImprovementCandidate[] = [];
  const openTitles = new Set(snapshot.openPullRequestTitles.map(normalizeTitle));

  for (const check of snapshot.failingChecks) {
    const title = `Fix failing check: ${check.name.trim()}`;
    if (!check.name.trim() || openTitles.has(normalizeTitle(title))) continue;
    candidates.push({
      id: `check-${slug(check.name)}`,
      title,
      description: `Investigate and resolve the repository check currently failing: ${check.name}. Source evidence: ${check.url ?? "check reported by repository observer"}.`,
      acceptanceCriteria: [
        `The ${check.name} check passes on the proposed repository change.`,
        "Verification evidence records successful execution of the affected check.",
      ],
      source: "failing-check",
    });
  }

  for (const issue of snapshot.issues) {
    const title = issue.title.trim();
    if (!issue.id.trim() || !title || openTitles.has(normalizeTitle(title))) continue;
    candidates.push({
      id: `issue-${slug(issue.id)}`,
      title: `Address repository issue: ${title}`,
      description: `Resolve issue ${issue.id}: ${title}. Labels: ${issue.labels.join(", ") || "none"}.`,
      acceptanceCriteria: [
        `The reported issue ${issue.id} is addressed in the repository change.`,
        "Relevant verification checks pass and produce evidence.",
      ],
      source: "issue",
    });
  }

  return candidates;
}

/** Selects the highest-priority observed candidate and converts it to a task. */
export function chooseRepositoryImprovementTask(
  snapshot: RepositorySnapshot,
): ImprovementTask | null {
  const candidate = discoverRepositoryImprovementCandidates(snapshot)[0];
  if (!candidate) return null;
  return {
    id: candidate.id,
    title: candidate.title,
    description: candidate.description,
    risk: "medium",
    acceptanceCriteria: candidate.acceptanceCriteria,
  };
}

function normalizeTitle(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function slug(value: string): string {
  const result = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return result || "unknown";
}
