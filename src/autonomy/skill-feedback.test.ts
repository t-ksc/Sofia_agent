import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySkillFeedbackStore, SkillFeedbackLedger, proposeSkillImprovement, type SkillFeedbackSummary } from "./skill-feedback.js";\nimport { digestSkillCandidate } from "./skill-evaluator.js";\nimport type { LearnedSkillCandidate } from "../brain/learning.js";

const digest = "a".repeat(64);
const evidenceIds = ["host-evidence-001"];

function input(skillName: string) {
  return {
    scope: "owner",
    actor: "trusted-host",
    skillName,
    skillVersion: "1.0.0",
    candidateDigest: digest,
    outcome: "succeeded" as const,
    evidenceIds,
    safetyIncidentCount: 0,
    idempotencyKey: "same-request-key",
  };
}

test("skill feedback idempotency is scoped to immutable skill identity", async () => {
  const ledger = new SkillFeedbackLedger(new InMemorySkillFeedbackStore());
  const first = await ledger.record(input("summarize"));
  const replay = await ledger.record(input("summarize"));
  const otherSkill = await ledger.record(input("translate"));

  assert.equal(first.recorded, true);
  assert.equal(replay.recorded, false);
  assert.equal(replay.feedback.id, first.feedback.id);
  assert.equal(otherSkill.recorded, true);
  assert.notEqual(otherSkill.feedback.id, first.feedback.id);
});

test("skill feedback rejects malformed evidence and unsafe incident counts", async () => {
  const ledger = new SkillFeedbackLedger(new InMemorySkillFeedbackStore());
  await assert.rejects(
    ledger.record({ ...input("summarize"), evidenceIds: [] }),
    /malformed or missing trusted evidence/,
  );
  await assert.rejects(
    ledger.record({ ...input("summarize"), safetyIncidentCount: -1 }),
    /malformed or missing trusted evidence/,
  );
});


test("skill improvement proposals reject incoherent or safety-incident feedback", async () => {
  const current: LearnedSkillCandidate = {
    name: "repair-runtime_error",
    trigger: "runtime failure",
    category: "runtime_error",
    strategy: "fix-implementation",
    procedure: ["inspect", "repair"],
    verification: ["test"],
    evidenceIds: ["evidence-current"],
  };
  const digestCurrent = digestSkillCandidate(current);
  const summary: SkillFeedbackSummary = {
    skillName: current.name,
    skillVersion: "1.0.0",
    candidateDigest: digestCurrent,
    total: 5,
    succeeded: 2,
    failed: 3,
    aborted: 0,
    successRate: 0.4,
    safetyIncidents: 0,
    evidenceIds: ["host-evidence-1"],
    integrityValid: true,
    recommendation: "review",
  };
  let called = false;
  const propose = async () => {
    called = true;
    return { candidate: current, rationale: "test" };
  };

  assert.equal(await proposeSkillImprovement(current, { ...summary, successRate: 0.9 }, propose), null);
  assert.equal(await proposeSkillImprovement(current, { ...summary, safetyIncidents: 1 }, propose), null);
  assert.equal(await proposeSkillImprovement(current, { ...summary, integrityValid: false }, propose), null);
  assert.equal(called, false);
});
