import assert from "node:assert/strict";
import test from "node:test";
import { InMemorySkillLedger, type LearnedSkillCandidate } from "./learning.js";

const candidate: LearnedSkillCandidate = {
  name: "repair-type_error",
  trigger: "type mismatch",
  category: "type_error",
  strategy: "fix-implementation",
  procedure: ["inspect evidence", "repair", "verify"],
  verification: ["typecheck", "test"],
  evidenceIds: ["evidence-1"],
};

test("ledger snapshots candidates on record and list", () => {
  const ledger = new InMemorySkillLedger();
  ledger.record(candidate);
  candidate.procedure.push("mutated after record");
  candidate.evidenceIds.push("evidence-2");

  const listed = ledger.list();
  assert.deepEqual(listed[0]?.procedure, ["inspect evidence", "repair", "verify"]);
  assert.deepEqual(listed[0]?.evidenceIds, ["evidence-1"]);

  listed[0]?.procedure.push("mutated returned copy");
  listed[0]?.verification.push("mutated returned copy");
  assert.deepEqual(ledger.list()[0]?.procedure, ["inspect evidence", "repair", "verify"]);
  assert.deepEqual(ledger.list()[0]?.verification, ["typecheck", "test"]);
});

test("ledger deduplicates identical snapshots but retains candidates with distinct provenance", () => {
  const ledger = new InMemorySkillLedger();
  ledger.record(candidate);
  ledger.record({ ...candidate, procedure: [...candidate.procedure], verification: [...candidate.verification], evidenceIds: [...candidate.evidenceIds] });
  assert.equal(ledger.list().length, 1);

  ledger.record({ ...candidate, trigger: "different trigger" });
  assert.equal(ledger.list().length, 2);
});

test("ledger rejects malformed candidate input at runtime", () => {
  const ledger = new InMemorySkillLedger();
  assert.throws(() => ledger.record(null as unknown as LearnedSkillCandidate), /must be an object/);
});
