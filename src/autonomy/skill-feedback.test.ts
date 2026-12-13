import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySkillFeedbackStore, SkillFeedbackLedger } from "./skill-feedback.js";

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
