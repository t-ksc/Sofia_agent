import { createHash } from "node:crypto";

import type { FailureCategory, Strategy } from "./types.js";

export interface LearnedSkillCandidate {
  name: string;
  trigger: string;
  category: FailureCategory;
  strategy: Strategy;
  procedure: string[];
  verification: string[];
  evidenceIds: string[];
}

export interface SkillLedger {
  record(candidate: LearnedSkillCandidate): void;
  list(): readonly LearnedSkillCandidate[];
}

function cloneCandidate(candidate: LearnedSkillCandidate): LearnedSkillCandidate {
  return {
    name: candidate.name,
    trigger: candidate.trigger,
    category: candidate.category,
    strategy: candidate.strategy,
    procedure: [...candidate.procedure],
    verification: [...candidate.verification],
    evidenceIds: [...candidate.evidenceIds],
  };
}

/** In-memory ledger with content-based identity and defensive copies at its boundary. */
export class InMemorySkillLedger implements SkillLedger {
  private readonly entries = new Map<string, LearnedSkillCandidate>();

  record(candidate: LearnedSkillCandidate): void {
    if (!candidate || typeof candidate !== "object") {
      throw new Error("Learned skill candidate must be an object.");
    }
    const snapshot = cloneCandidate(candidate);
    const canonical = JSON.stringify({
      name: snapshot.name,
      trigger: snapshot.trigger,
      category: snapshot.category,
      strategy: snapshot.strategy,
      procedure: snapshot.procedure,
      verification: snapshot.verification,
      evidenceIds: snapshot.evidenceIds,
    });
    const key = createHash("sha256").update(canonical, "utf8").digest("hex");
    if (!this.entries.has(key)) this.entries.set(key, snapshot);
  }

  list(): readonly LearnedSkillCandidate[] {
    // A readonly array alone does not protect nested mutable fields; return snapshots.
    return [...this.entries.values()].map(cloneCandidate);
  }
}

export function shouldLearn(
  completed: boolean,
  verificationPassed: boolean,
  evidenceIds: readonly string[],
): boolean {
  return completed && verificationPassed && evidenceIds.length > 0;
}

export function buildSkillCandidate(input: {
  category: FailureCategory;
  strategy: Strategy;
  message: string;
  evidenceIds: string[];
}): LearnedSkillCandidate {
  return {
    name: `repair-${input.category}`,
    trigger: input.message.slice(0, 240),
    category: input.category,
    strategy: input.strategy,
    procedure: [
      "inspect trusted failure evidence",
      "apply the selected repair strategy",
      "run the trusted verification that failed",
      "confirm the full task verification passes",
    ],
    verification: ["typecheck", "test", "build"],
    evidenceIds: [...input.evidenceIds],
  };
}
