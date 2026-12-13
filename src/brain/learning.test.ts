import test from "node:test";
import assert from "node:assert/strict";
import { buildSkillCandidate, shouldLearn, InMemorySkillLedger } from "./learning.js";

test("skill learning requires completed verified work with evidence", () => {
  assert.equal(shouldLearn(true, true, ["verification:1"]), true);
  assert.equal(shouldLearn(false, true, ["verification:1"]), false);
  assert.equal(shouldLearn(true, false, ["verification:1"]), false);
  assert.equal(shouldLearn(true, true, []), false);
});

test("skill candidates redact secrets and bound evidence identifiers", () => {
  const secret = "sk-12345678901234567890";
  const candidate = buildSkillCandidate({
    category: "type_error",
    strategy: "fix-implementation",
    message: "Provider returned token " + secret,
    evidenceIds: ["evidence-" + secret, ...Array.from({ length: 50 }, (_, i) => "e-" + i)],
  });
  assert.equal(candidate.trigger.includes(secret), false);
  assert.equal(candidate.evidenceIds.some((id) => id.includes(secret)), false);
  assert.equal(candidate.evidenceIds.length, 40);
  assert.ok(candidate.evidenceIds.every((id) => id.length <= 200));
});

test("skill ledger deduplicates identical repair procedures", () => {
  const ledger = new InMemorySkillLedger();
  const candidate = buildSkillCandidate({
    category: "type_error",
    strategy: "fix-implementation",
    message: "Compiler type mismatch",
    evidenceIds: ["verify-1"],
  });
  ledger.record(candidate);
  ledger.record(candidate);
  assert.equal(ledger.list().length, 1);
});
