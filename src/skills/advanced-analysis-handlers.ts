import { getAdvancedSkill } from "./advanced-skill-catalog.js";
import { AdvancedSkillRegistry, type AdvancedSkillHandler } from "./advanced-skill-runtime.js";

type Input = Record<string, unknown>;
function record(value: unknown): Input {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Input must be an object.");
  return value as Input;
}
function text(value: unknown, key: string, max = 2_000): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new TypeError(key + " must be non-empty text within the length limit.");
  return value.trim();
}
function list(value: unknown, key: string, max = 500): Input[] {
  if (!Array.isArray(value) || value.length > max || value.some(item => !item || typeof item !== "object" || Array.isArray(item))) throw new TypeError(key + " must be a bounded list of objects.");
  return value as Input[];
}
function finite(value: unknown, key: string, min = -Number.MAX_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw new TypeError(key + " must be a finite number within range.");
  return value;
}
function clamp(value: number, min: number, max: number): number { return Math.min(max, Math.max(min, value)); }

/** Scores supplied evidence metadata; a score is not proof that a source or claim is true. */
export const evidenceQualityAnalyzer = (input: unknown) => {
  const value = record(input);
  const sources = list(value.sources, "sources", 200).map((source, index) => {
    const id = text(source.id, "sources[" + index + "].id", 200);
    const authority = finite(source.authority, "authority", 0, 1);
    const directness = finite(source.directness, "directness", 0, 1);
    const transparency = finite(source.transparency, "transparency", 0, 1);
    const independence = finite(source.independence, "independence", 0, 1);
    const freshness = finite(source.freshness, "freshness", 0, 1);
    const score = 0.25 * authority + 0.2 * directness + 0.15 * transparency + 0.2 * independence + 0.2 * freshness;
    return { id, score: Number(score.toFixed(4)), band: score >= 0.8 ? "strong-metadata" : score >= 0.6 ? "moderate-metadata" : "weak-metadata", dimensions: { authority, directness, transparency, independence, freshness }, verifiedTruth: false };
  }).sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return { sources, count: sources.length, weighting: { authority: 0.25, directness: 0.2, transparency: 0.15, independence: 0.2, freshness: 0.2 }, calibration: "heuristic-not-probability" };
};

/** Tests a hypothesis against explicitly labelled evidence; it cannot establish causation. */
export const hypothesisEvaluator = (input: unknown) => {
  const value = record(input);
  const hypothesis = text(value.hypothesis, "hypothesis", 4_000);
  const evidence = list(value.evidence, "evidence", 200).map((item, index) => {
    const id = text(item.id, "evidence[" + index + "].id", 200);
    const stance = item.stance;
    if (stance !== "supports" && stance !== "refutes" && stance !== "neutral") throw new TypeError("evidence stance must be supports, refutes, or neutral.");
    const weight = finite(item.weight, "weight", 0, 1);
    return { id, stance, weight };
  });
  const support = evidence.filter(item => item.stance === "supports").reduce((sum, item) => sum + item.weight, 0);
  const refute = evidence.filter(item => item.stance === "refutes").reduce((sum, item) => sum + item.weight, 0);
  const total = support + refute;
  const balance = total === 0 ? 0 : (support - refute) / total;
  const assessment = total === 0 ? "insufficient-evidence" : balance >= 0.35 ? "evidence-favors" : balance <= -0.35 ? "evidence-opposes" : "mixed-evidence";
  return { hypothesis, assessment, supportWeight: Number(support.toFixed(4)), refuteWeight: Number(refute.toFixed(4)), neutralCount: evidence.filter(item => item.stance === "neutral").length, evidenceCount: evidence.length, balance: Number(balance.toFixed(4)), evidenceIds: evidence.map(item => item.id), causalConclusion: false, humanReviewRecommended: assessment === "mixed-evidence" || assessment === "insufficient-evidence" };
};

/** Computes scenario-weighted outcomes from user-supplied probabilities and impacts. */
export const scenarioAnalyzer = (input: unknown) => {
  const value = record(input);
  const scenarios = list(value.scenarios, "scenarios", 100).map((item, index) => ({
    id: text(item.id, "scenarios[" + index + "].id", 200),
    probability: finite(item.probability, "probability", 0, 1),
    impact: finite(item.impact, "impact", -100, 100),
    assumptions: Array.isArray(item.assumptions) ? item.assumptions.filter((x): x is string => typeof x === "string").slice(0, 20) : [],
  }));
  const probabilityTotal = scenarios.reduce((sum, item) => sum + item.probability, 0);
  if (scenarios.length && Math.abs(probabilityTotal - 1) > 0.02) throw new RangeError("Scenario probabilities must sum to 1 within a 0.02 tolerance.");
  const expectedImpact = scenarios.reduce((sum, item) => sum + item.probability * item.impact, 0);
  const variance = scenarios.reduce((sum, item) => sum + item.probability * (item.impact - expectedImpact) ** 2, 0);
  return { scenarios, probabilityTotal: Number(probabilityTotal.toFixed(4)), expectedImpact: Number(expectedImpact.toFixed(4)), outcomeStdDev: Number(Math.sqrt(variance).toFixed(4)), worstCase: scenarios.length ? Math.min(...scenarios.map(item => item.impact)) : null, bestCase: scenarios.length ? Math.max(...scenarios.map(item => item.impact)) : null, forecast: false, assumptionsAreUserSupplied: true };
};

/** Ranks alternatives using explicit criteria weights and scores; does not make the decision. */
export const decisionMatrixAnalyzer = (input: unknown) => {
  const value = record(input);
  const criteria = list(value.criteria, "criteria", 50).map((item, index) => ({ id: text(item.id, "criteria[" + index + "].id", 100), weight: finite(item.weight, "weight", 0, 1) }));
  if (new Set(criteria.map(item => item.id)).size !== criteria.length) throw new TypeError("Criterion IDs must be unique.");
  const weightTotal = criteria.reduce((sum, item) => sum + item.weight, 0);
  if (criteria.length && Math.abs(weightTotal - 1) > 0.02) throw new RangeError("Criterion weights must sum to 1 within a 0.02 tolerance.");
  const alternatives = list(value.alternatives, "alternatives", 100).map((item, index) => {
    const id = text(item.id, "alternatives[" + index + "].id", 200);
    if (!item.scores || typeof item.scores !== "object" || Array.isArray(item.scores)) throw new TypeError("Alternative scores must be an object keyed by criterion ID.");
    const scores = item.scores as Record<string, unknown>;
    const weightedScore = criteria.reduce((sum, criterion) => sum + criterion.weight * finite(scores[criterion.id], "score." + criterion.id, 0, 100), 0);
    return { id, weightedScore: Number(weightedScore.toFixed(4)), scores: Object.fromEntries(criteria.map(criterion => [criterion.id, scores[criterion.id]])) };
  }).sort((a, b) => b.weightedScore - a.weightedScore || a.id.localeCompare(b.id));
  return { criteria, alternatives, ranking: alternatives.map((item, index) => ({ id: item.id, rank: index + 1, weightedScore: item.weightedScore })), recommendationMade: false, requiresHumanDecision: true };
};

/** Fits a least-squares line to ordered numeric observations and reports descriptive trend only. */
export const trendAnalyzer = (input: unknown) => {
  const value = record(input);
  const observations = list(value.observations, "observations", 2_000).map((item, index) => ({
    at: text(item.at, "observations[" + index + "].at", 100),
    value: finite(item.value, "value"),
  })).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (observations.some(item => !Number.isFinite(Date.parse(item.at)))) throw new TypeError("Observation at values must be valid date strings.");
  if (observations.length < 2) throw new RangeError("At least two observations are required.");
  const xs = observations.map(item => Date.parse(item.at) / 86_400_000);
  if (new Set(xs).size !== xs.length) throw new TypeError("Observation timestamps must be unique.");
  const ys = observations.map(item => item.value);
  const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
  const meanY = ys.reduce((a, b) => a + b, 0) / ys.length;
  const denom = xs.reduce((sum, x) => sum + (x - meanX) ** 2, 0);
  const slopePerDay = xs.reduce((sum, x, i) => sum + (x - meanX) * (ys[i]! - meanY), 0) / denom;
  const intercept = meanY - slopePerDay * meanX;
  const residual = xs.reduce((sum, x, i) => sum + (ys[i]! - (intercept + slopePerDay * x)) ** 2, 0);
  const total = ys.reduce((sum, y) => sum + (y - meanY) ** 2, 0);
  const rSquared = total === 0 ? 1 : clamp(1 - residual / total, 0, 1);
  return { observationCount: observations.length, start: observations[0]!.at, end: observations[observations.length - 1]!.at, slopePerDay: Number(slopePerDay.toFixed(6)), direction: slopePerDay > 0 ? "up" : slopePerDay < 0 ? "down" : "flat", rSquared: Number(rSquared.toFixed(4)), fittedTrendOnly: true, causalInference: false };
};

const HANDLERS: ReadonlyArray<{ id: string; handler: AdvancedSkillHandler }> = [
  { id: "research.02", handler: evidenceQualityAnalyzer },
  { id: "research.04", handler: hypothesisEvaluator },
  { id: "research.06", handler: scenarioAnalyzer },
  { id: "research.09", handler: decisionMatrixAnalyzer },
  { id: "research.10", handler: trendAnalyzer },
];
export function registerVerifiedAdvancedAnalysisSkills(registry: AdvancedSkillRegistry): string[] {
  const registered: string[] = [];
  for (const item of HANDLERS) {
    const definition = getAdvancedSkill(item.id);
    if (!definition || definition.status !== "verified") continue;
    registry.register(definition, item.handler);
    registered.push(item.id);
  }
  return registered;
}
