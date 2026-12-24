/**
 * Host-orchestrated self-development cycle.
 *
 * This module coordinates a single autonomous improvement iteration without
 * coupling the brain to a particular Git provider, test runner, or deployment.
 * The host supplies evidence-backed adapters. Candidate changes are applied
 * only after validation; failed post-apply verification triggers rollback.
 */

export type SelfDevelopmentStage =
  | "analyzing"
  | "proposing"
  | "validating"
  | "applying"
  | "verifying"
  | "rolling-back"
  | "rolled-back"
  | "completed"
  | "rejected"
  | "failed";

export interface SelfDevelopmentEvidence {
  id: string;
  source: "host";
  summary: string;
}

export interface SelfDevelopmentFinding {
  objective: string;
  evidence: SelfDevelopmentEvidence[];
  severity: "low" | "medium" | "high";
}

export interface SelfDevelopmentCandidate<Candidate> {
  candidate: Candidate;
  rationale: string;
  evidenceIds: string[];
}

export interface SelfDevelopmentResult<Candidate> {
  stage: SelfDevelopmentStage;
  finding?: SelfDevelopmentFinding;
  candidate?: SelfDevelopmentCandidate<Candidate>;
  verificationEvidence: SelfDevelopmentEvidence[];
  rollbackEvidence?: SelfDevelopmentEvidence[];
  detail: string;
}

export interface SelfDevelopmentAdapters<Candidate> {
  analyze(signal: AbortSignal): Promise<SelfDevelopmentFinding | null>;
  propose(finding: SelfDevelopmentFinding, signal: AbortSignal): Promise<SelfDevelopmentCandidate<Candidate>>;
  validate(candidate: SelfDevelopmentCandidate<Candidate>, signal: AbortSignal): Promise<{
    passed: boolean;
    evidence: SelfDevelopmentEvidence[];
    detail: string;
  }>;
  /**
   * High-severity changes require an explicit host-controlled approval.
   * The model cannot approve its own proposal; the host must provide evidence.
   */
  authorizeHighRisk?(
    finding: SelfDevelopmentFinding,
    candidate: SelfDevelopmentCandidate<Candidate>,
    signal: AbortSignal,
  ): Promise<{ approved: boolean; evidence: SelfDevelopmentEvidence[]; detail: string }>;
  apply(candidate: SelfDevelopmentCandidate<Candidate>, signal: AbortSignal): Promise<{
    checkpointId: string;
    evidence: SelfDevelopmentEvidence[];
  }>;
  verify(checkpointId: string, signal: AbortSignal): Promise<{
    passed: boolean;
    evidence: SelfDevelopmentEvidence[];
    detail: string;
  }>;
  rollback(checkpointId: string, signal: AbortSignal): Promise<SelfDevelopmentEvidence[]>;
}

function hasTrustedEvidence(evidence: unknown): evidence is SelfDevelopmentEvidence[] {
  return Array.isArray(evidence) && evidence.length > 0 && evidence.every((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const value = item as Partial<SelfDevelopmentEvidence>;
    return value.source === "host" && typeof value.id === "string" &&
      value.id.trim().length > 0 && typeof value.summary === "string" &&
      value.summary.trim().length > 0;
  });
}

function isValidFinding(value: unknown): value is SelfDevelopmentFinding {
  if (!value || typeof value !== "object") return false;
  const finding = value as Partial<SelfDevelopmentFinding>;
  return typeof finding.objective === "string" && finding.objective.trim().length > 0 &&
    (finding.severity === "low" || finding.severity === "medium" || finding.severity === "high") &&
    hasTrustedEvidence(finding.evidence);
}

function isValidCandidate<Candidate>(value: unknown): value is SelfDevelopmentCandidate<Candidate> {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<SelfDevelopmentCandidate<Candidate>>;
  return typeof candidate.rationale === "string" && candidate.rationale.trim().length > 0 &&
    Array.isArray(candidate.evidenceIds) && candidate.evidenceIds.length > 0 &&
    candidate.evidenceIds.every((id) => typeof id === "string" && id.trim().length > 0) &&
    Object.prototype.hasOwnProperty.call(candidate, "candidate");
}

/**
 * Runs one complete improvement cycle. This function does not deploy or publish:
 * deployment is a separate host decision that may consume the verified result.
 */
export async function runSelfDevelopmentCycle<Candidate>(
  adapters: SelfDevelopmentAdapters<Candidate>,
  signal: AbortSignal,
): Promise<SelfDevelopmentResult<Candidate>> {
  const verificationEvidence: SelfDevelopmentEvidence[] = [];
  let finding: SelfDevelopmentFinding | null = null;
  let candidate: SelfDevelopmentCandidate<Candidate> | undefined;
  let checkpointId: string | undefined;

  try {
    if (signal.aborted) throw signal.reason ?? new Error("Self-development cycle aborted.");
    finding = await adapters.analyze(signal);
    if (!finding) {
      return { stage: "completed", verificationEvidence, detail: "No actionable finding." };
    }
    if (!isValidFinding(finding)) {
      return { stage: "rejected", finding, verificationEvidence, detail: "Finding lacks trusted host evidence." };
    }

    candidate = await adapters.propose(finding, signal);
    if (!isValidCandidate<Candidate>(candidate) ||
        !candidate.evidenceIds.every((id) => finding!.evidence.some((e) => e.id === id))) {
      return { stage: "rejected", finding, candidate, verificationEvidence, detail: "Proposal is not grounded in finding evidence." };
    }

    const validation = await adapters.validate(candidate, signal);
    verificationEvidence.push(...validation.evidence);
    if (!hasTrustedEvidence(validation.evidence) || !validation.passed) {
      return { stage: "rejected", finding, candidate, verificationEvidence, detail: validation.detail };
    }

    if (finding.severity === "high") {
      if (!adapters.authorizeHighRisk) {
        return {
          stage: "rejected", finding, candidate, verificationEvidence,
          detail: "High-severity changes require explicit host approval before apply.",
        };
      }
      const authorization = await adapters.authorizeHighRisk(finding, candidate, signal);
      if (!hasTrustedEvidence(authorization.evidence)) {
        return {
          stage: "rejected", finding, candidate,
          verificationEvidence: [...verificationEvidence],
          detail: "High-risk approval did not provide trusted host evidence.",
        };
      }
      verificationEvidence.push(...authorization.evidence);
      if (!authorization.approved) {
        return {
          stage: "rejected", finding, candidate, verificationEvidence,
          detail: authorization.detail || "High-risk change was not approved by the host.",
        };
      }
    }

    const applied = await adapters.apply(candidate, signal);
    checkpointId = applied.checkpointId;
    verificationEvidence.push(...applied.evidence);
    if (typeof checkpointId !== "string" || !checkpointId.trim() || !hasTrustedEvidence(applied.evidence)) {
      throw new Error("Apply adapter did not return a valid checkpoint and trusted evidence.");
    }

    const verification = await adapters.verify(checkpointId, signal);
    verificationEvidence.push(...verification.evidence);
    if (verification && verification.passed === true && hasTrustedEvidence(verification.evidence)) {
      return { stage: "completed", finding, candidate, verificationEvidence, detail: verification.detail };
    }

    const rollbackEvidence = await adapters.rollback(checkpointId, new AbortController().signal);
    if (!hasTrustedEvidence(rollbackEvidence)) {
      return { stage: "failed", finding, candidate, verificationEvidence, rollbackEvidence,
        detail: "Post-apply verification failed and rollback evidence is invalid." };
    }
    return { stage: "rolled-back", finding, candidate, verificationEvidence, rollbackEvidence,
      detail: "Post-apply verification failed; rollback completed with host evidence." };
  } catch (error) {
    if (checkpointId) {
      try {
        const rollbackEvidence = await adapters.rollback(checkpointId, new AbortController().signal);
        return { stage: hasTrustedEvidence(rollbackEvidence) ? "rolled-back" : "failed",
          finding: finding ?? undefined, candidate, verificationEvidence, rollbackEvidence,
          detail: error instanceof Error ? error.message : "Cycle failed; rollback attempted." };
      } catch {
        return { stage: "failed", finding: finding ?? undefined, candidate, verificationEvidence,
          detail: "Cycle failed and rollback could not be confirmed." };
      }
    }
    return { stage: "failed", finding: finding ?? undefined, candidate, verificationEvidence,
      detail: error instanceof Error ? error.message : "Self-development cycle failed." };
  }
}
