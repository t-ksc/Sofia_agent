import test from "node:test";
import assert from "node:assert/strict";
import { evidenceQualityAnalyzer, hypothesisEvaluator, scenarioAnalyzer, decisionMatrixAnalyzer, trendAnalyzer, registerVerifiedAdvancedAnalysisSkills } from "./advanced-analysis-handlers.js";
import { AdvancedSkillRegistry } from "./advanced-skill-runtime.js";

test("evidence quality ranks supplied metadata without claiming truth", () => {
  const result = evidenceQualityAnalyzer({ sources: [
    { id: "strong", authority: 1, directness: 1, transparency: 1, independence: 1, freshness: 1 },
    { id: "weak", authority: 0.2, directness: 0.2, transparency: 0.2, independence: 0.2, freshness: 0.2 },
  ] });
  assert.equal(result.sources[0]?.id, "strong");
  assert.equal(result.sources[0]?.verifiedTruth, false);
  assert.equal(result.calibration, "heuristic-not-probability");
});

test("hypothesis evaluator preserves mixed evidence and does not infer causation", () => {
  const result = hypothesisEvaluator({ hypothesis: "H", evidence: [
    { id: "a", stance: "supports", weight: 0.6 },
    { id: "b", stance: "refutes", weight: 0.5 },
  ] });
  assert.equal(result.assessment, "mixed-evidence");
  assert.equal(result.causalConclusion, false);
  assert.deepEqual(result.evidenceIds, ["a", "b"]);
});

test("scenario analyzer validates probabilities and reports weighted outcomes", () => {
  const result = scenarioAnalyzer({ scenarios: [
    { id: "good", probability: 0.7, impact: 10 },
    { id: "bad", probability: 0.3, impact: -20 },
  ] });
  assert.equal(result.expectedImpact, 1);
  assert.equal(result.forecast, false);
  assert.throws(() => scenarioAnalyzer({ scenarios: [{ id: "x", probability: 0.4, impact: 1 }] }), /sum to 1/);
});

test("decision matrix uses explicit weights and leaves decision to human", () => {
  const result = decisionMatrixAnalyzer({ criteria: [
    { id: "cost", weight: 0.5 }, { id: "quality", weight: 0.5 },
  ], alternatives: [
    { id: "A", scores: { cost: 90, quality: 60 } },
    { id: "B", scores: { cost: 70, quality: 90 } },
  ] });
  assert.equal(result.ranking[0]?.id, "B");
  assert.equal(result.requiresHumanDecision, true);
  assert.throws(() => decisionMatrixAnalyzer({ criteria: [{ id: "a", weight: 1 }], alternatives: [{ id: "x", scores: {} }] }), /score.a/);
});

test("trend analyzer fits a descriptive linear trend and rejects duplicate timestamps", () => {
  const result = trendAnalyzer({ observations: [
    { at: "2026-01-01", value: 1 }, { at: "2026-01-02", value: 2 }, { at: "2026-01-03", value: 3 },
  ] });
  assert.equal(result.direction, "up");
  assert.equal(result.rSquared, 1);
  assert.equal(result.causalInference, false);
  assert.throws(() => trendAnalyzer({ observations: [{ at: "2026-01-01", value: 1 }, { at: "2026-01-01", value: 2 }] }), /unique/);
});

test("advanced analysis skills register only after catalog verification", () => {
  const registry = new AdvancedSkillRegistry();
  assert.deepEqual(registerVerifiedAdvancedAnalysisSkills(registry), ["analysis.01", "analysis.02", "analysis.03", "analysis.04", "analysis.05"]);\n  assert.equal(registry.list().length, 5);
});
