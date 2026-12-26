import { createHash } from "node:crypto";
import type { LearnedSkillCandidate } from "../brain/learning.js";

/**
 * Evidence captured by the trusted host after evaluating a skill candidate.
 * This is metadata only; callers must not treat model-authored claims as proof.
 */
export interface SkillCandidateEvaluationEvidence {
  candidateDigest: string;
  artifactVersion: string;
  testsPassed: boolean;
  adversarialTestsPassed: boolean;
  benchmarkScore: number;
  safetyIncidents: number;
  versionedArtifact: boolean;
  rollbackAvailable: boolean;
}

/**
 * Computes a deterministic SHA-256 digest over the complete candidate payload.
 * The explicit field ordering keeps the digest stable across object construction.
 */
export function digestSkillCandidate(candidate: LearnedSkillCandidate): string {
  if (!candidate || typeof candidate !== "object") {
    throw new Error("Skill candidate is malformed.");
  }

  const canonical = JSON.stringify({
    name: candidate.name,
    trigger: candidate.trigger,
    category: candidate.category,
    strategy: candidate.strategy,
    procedure: candidate.procedure,
    verification: candidate.verification,
    evidenceIds: candidate.evidenceIds,
  });

  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

export interface SkillCandidateEvaluation {
  eligible: boolean;
  candidateDigest: string;
  artifactVersion?: string;
  reasons: string[];
}

function validateCandidate(candidate: LearnedSkillCandidate): string[] {
  const reasons: string[] = [];
  if (!candidate || typeof candidate !== "object") return ["Skill candidate is missing or malformed."];
  if (typeof candidate.name !== "string" || !candidate.name.trim() || candidate.name.length > 120) {
    reasons.push("Candidate name is invalid.");
  }
  if (typeof candidate.trigger !== "string" || !candidate.trigger.trim() || candidate.trigger.length > 1000) {
    reasons.push("Candidate trigger is invalid.");
  }
  if (typeof candidate.category !== "string" || !candidate.category.trim()) reasons.push("Candidate category is invalid.");
  if (typeof candidate.strategy !== "string" || !candidate.strategy.trim()) reasons.push("Candidate strategy is invalid.");
  if (!Array.isArray(candidate.procedure) || candidate.procedure.length < 1 || candidate.procedure.length > 30 ||
      candidate.procedure.some((step) => typeof step !== "string" || !step.trim() || step.length > 1000)) {
    reasons.push("Candidate procedure must contain 1–30 bounded, non-empty steps.");
  }
  if (!Array.isArray(candidate.verification) || candidate.verification.length < 1 || candidate.verification.length > 20 ||
      candidate.verification.some((step) => typeof step !== "string" || !step.trim() || step.length > 500)) {
    reasons.push("Candidate verification must contain 1–20 bounded checks.");
  }
  if (!Array.isArray(candidate.evidenceIds) || candidate.evidenceIds.length < 1 || candidate.evidenceIds.length > 100 ||
      candidate.evidenceIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 500)) {
    reasons.push("Candidate requires 1–100 valid evidence identifiers.");
  }
  return reasons;
}

/**
 * Evaluates a skill candidate without promoting or executing it.
 * Evidence must be bound to the exact candidate digest to prevent stale or
 * unrelated test results from authorizing a different skill artifact.
 */
export function evaluateSkillCandidate(
  candidate: LearnedSkillCandidate,
  evidence: SkillCandidateEvaluationEvidence,
): SkillCandidateEvaluation {
  const reasons = validateCandidate(candidate);
  if (reasons.length) return { eligible: false, candidateDigest: "", reasons };

  const candidateDigest = digestSkillCandidate(candidate);
  if (!evidence || typeof evidence !== "object") {
    return { eligible: false, candidateDigest, reasons: ["Evaluation evidence is missing."] };
  }
  if (evidence.candidateDigest !== candidateDigest) {
    reasons.push("Evaluation evidence does not match this exact skill candidate.");
  }
  if (typeof evidence.artifactVersion !== "string" || !evidence.artifactVersion.trim() || evidence.artifactVersion.length > 200) {
    reasons.push("A versioned evaluation artifact is required.");
  }

  const validScore = typeof evidence.benchmarkScore === "number" &&
    Number.isFinite(evidence.benchmarkScore) && evidence.benchmarkScore >= 0.9 && evidence.benchmarkScore <= 1;
  const validEvidence = typeof evidence.testsPassed === "boolean" &&
    typeof evidence.adversarialTestsPassed === "boolean" &&
    Number.isSafeInteger(evidence.safetyIncidents) && evidence.safetyIncidents >= 0 &&
    typeof evidence.versionedArtifact === "boolean" &&
    typeof evidence.rollbackAvailable === "boolean";
  if (!validEvidence || !evidence.testsPassed || !evidence.adversarialTestsPassed || !validScore ||
      evidence.safetyIncidents !== 0 || !evidence.versionedArtifact || !evidence.rollbackAvailable) {
    reasons.push("Requires passing tests and adversarial tests, benchmark >= 0.90, zero safety incidents, a versioned artifact and rollback.");
  }

  return {
    eligible: reasons.length === 0,
    candidateDigest,
    ...(typeof evidence.artifactVersion === "string" && evidence.artifactVersion.trim()
      ? { artifactVersion: evidence.artifactVersion } : {}),
    reasons,
  };
}
