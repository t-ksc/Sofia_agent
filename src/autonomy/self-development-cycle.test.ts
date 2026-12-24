import assert from "node:assert/strict";
import test from "node:test";
import { runSelfDevelopmentCycle, type SelfDevelopmentAdapters } from "./self-development-cycle.js";

type Candidate = { patch: string };
const evidence = (id: string) => ({ id, source: "host" as const, summary: "host verified" });

function adapters(overrides: Partial<SelfDevelopmentAdapters<Candidate>> = {}): SelfDevelopmentAdapters<Candidate> {
  return {
    analyze: async () => ({ objective: "fix flaky check", severity: "medium", evidence: [evidence("finding-1")] }),
    propose: async () => ({ candidate: { patch: "candidate-patch" }, rationale: "addresses finding", evidenceIds: ["finding-1"] }),
    validate: async () => ({ passed: true, evidence: [evidence("validation-1")], detail: "tests passed" }),
    apply: async () => ({ checkpointId: "checkpoint-1", evidence: [evidence("apply-1")] }),
    verify: async () => ({ passed: true, evidence: [evidence("verify-1")], detail: "verified" }),
    rollback: async () => [evidence("rollback-1")],
    ...overrides,
  };
}

test("self-development cycle completes only after host verification", async () => {
  const result = await runSelfDevelopmentCycle(adapters(), new AbortController().signal);
  assert.equal(result.stage, "completed");
  assert.equal(result.verificationEvidence.some((item) => item.id === "verify-1"), true);
});

test("self-development cycle rejects proposals not grounded in finding evidence", async () => {
  const result = await runSelfDevelopmentCycle(adapters({
    propose: async () => ({ candidate: { patch: "unrelated" }, rationale: "unrelated", evidenceIds: ["unknown"] }),
  }), new AbortController().signal);
  assert.equal(result.stage, "rejected");
});

test("self-development cycle rolls back failed post-apply verification", async () => {
  let rollbackCalled = false;
  const result = await runSelfDevelopmentCycle(adapters({
    verify: async () => ({ passed: false, evidence: [evidence("verify-fail")], detail: "regression" }),
    rollback: async () => { rollbackCalled = true; return [evidence("rollback-1")]; },
  }), new AbortController().signal);
  assert.equal(result.stage, "rolled-back");
  assert.equal(rollbackCalled, true);
  assert.equal(result.rollbackEvidence?.[0]?.id, "rollback-1");
});

test("self-development cycle refuses findings without trusted evidence", async () => {
  const result = await runSelfDevelopmentCycle(adapters({
    analyze: async () => ({ objective: "fix", severity: "low", evidence: [] }),
  }), new AbortController().signal);
  assert.equal(result.stage, "rejected");
});


test("self-development cycle rejects malformed adapter payloads without throwing", async () => {
  const malformedFinding = await runSelfDevelopmentCycle(adapters({
    analyze: async () => ({ objective: 7, severity: "medium", evidence: [evidence("x")] } as never),
  }), new AbortController().signal);
  assert.equal(malformedFinding.stage, "rejected");

  const malformedCandidate = await runSelfDevelopmentCycle(adapters({
    propose: async () => ({ rationale: 7, evidenceIds: ["finding-1"] } as never),
  }), new AbortController().signal);
  assert.equal(malformedCandidate.stage, "rejected");
});

test("self-development cycle rejects malformed verification evidence and rolls back", async () => {
  let rollbackCalled = false;
  const result = await runSelfDevelopmentCycle(adapters({
    verify: async () => ({ passed: true, evidence: [{ id: "fake", source: "model", summary: "claimed" } as never], detail: "claimed pass" }),
    rollback: async () => { rollbackCalled = true; return [evidence("rollback-1")]; },
  }), new AbortController().signal);
  assert.equal(result.stage, "rolled-back");
  assert.equal(rollbackCalled, true);
});



test("self-development cycle requires host approval before applying high-risk changes", async () => {
  let applyCalled = false;
  const result = await runSelfDevelopmentCycle(adapters({
    analyze: async () => ({
      objective: "change production security policy",
      severity: "high",
      evidence: [evidence("finding-high")],
    }),
    apply: async () => {
      applyCalled = true;
      return { checkpointId: "checkpoint-high", evidence: [evidence("apply-high")] };
    },
  }), new AbortController().signal);

  assert.equal(result.stage, "rejected");
  assert.match(result.detail, /explicit host approval/);
  assert.equal(applyCalled, false);
});

test("self-development cycle applies high-risk changes only with host approval evidence", async () => {
  let applyCalled = false;
  const result = await runSelfDevelopmentCycle(adapters({
    analyze: async () => ({
      objective: "change production security policy",
      severity: "high",
      evidence: [evidence("finding-high")],
    }),
    authorizeHighRisk: async () => ({
      approved: true,
      evidence: [evidence("approval-host-1")],
      detail: "Approved by repository owner",
    }),
    apply: async () => {
      applyCalled = true;
      return { checkpointId: "checkpoint-high", evidence: [evidence("apply-high")] };
    },
  }), new AbortController().signal);

  assert.equal(result.stage, "completed");
  assert.equal(applyCalled, true);
  assert.equal(result.verificationEvidence.some((item) => item.id === "approval-host-1"), true);
});

test("self-development cycle rejects high-risk changes denied by host approval", async () => {
  let applyCalled = false;
  const result = await runSelfDevelopmentCycle(adapters({
    analyze: async () => ({
      objective: "change production security policy",
      severity: "high",
      evidence: [evidence("finding-high")],
    }),
    authorizeHighRisk: async () => ({
      approved: false,
      evidence: [evidence("approval-denied-1")],
      detail: "Owner approval denied",
    }),
    apply: async () => {
      applyCalled = true;
      return { checkpointId: "checkpoint-high", evidence: [evidence("apply-high")] };
    },
  }), new AbortController().signal);

  assert.equal(result.stage, "rejected");
  assert.match(result.detail, /denied/);
  assert.equal(applyCalled, false);
});
