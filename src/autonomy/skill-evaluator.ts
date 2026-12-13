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
