/** Shared Brain/provider defaults. Output caps apply only when explicitly configured. */

export const UNLIMITED_TOKENS = Number.MAX_SAFE_INTEGER;
export const DEFAULT_CONTEXT_TOKENS = 128_000;
export const DEFAULT_PROVIDER_TIMEOUT_MS = 300_000;
/** Safety ceiling only. Long-running jobs are not killed by a short wall clock. */
export const DEFAULT_BRAIN_TIMEOUT_MS = 24 * 60 * 60_000;
export const DEFAULT_ANTHROPIC_MAX_TOKENS = 64_000;
export const DEFAULT_JOB_LEASE_MS = 120_000;
export const DEFAULT_EMPTY_OUTPUT_RETRIES = 2;
export const DEFAULT_BRAIN_MODEL_CALLS = 24;
export const PACKING_OUTPUT_HEADROOM_TOKENS = 8_192;

export function optionalPositiveIntEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

export function positiveIntEnv(name: string, fallback: number, minimum = 1): number {
  return optionalPositiveIntEnv(name) ?? (Number.isSafeInteger(fallback) && fallback >= minimum ? fallback : minimum);
}

export function optionalNonNegativeIntEnv(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function configuredOutputCap(...names: string[]): number | undefined {
  const caps = names
    .map((name) => optionalPositiveIntEnv(name))
    .filter((value): value is number => value !== undefined);
  return caps.length ? Math.min(...caps) : undefined;
}

export function routeContextWindow(routeId: string): number {
  return optionalPositiveIntEnv("SOFIA_" + routeId.toUpperCase() + "_CONTEXT")
    ?? optionalPositiveIntEnv("SOFIA_BRAIN_MAX_CONTEXT_TOKENS")
    ?? DEFAULT_CONTEXT_TOKENS;
}

export function routeOutputCap(routeId: string): number | undefined {
  return configuredOutputCap(
    "SOFIA_" + routeId.toUpperCase() + "_MAX_OUTPUT",
    "SOFIA_BRAIN_MAX_OUTPUT_TOKENS",
  );
}

export function phaseOutputCap(phase: string): number | undefined {
  return configuredOutputCap(
    "SOFIA_BRAIN_" + phase.toUpperCase() + "_MAX_OUTPUT",
    "SOFIA_BRAIN_MAX_OUTPUT_TOKENS",
  );
}

export function subagentOutputCap(): number | undefined {
  return configuredOutputCap("SOFIA_SUBAGENT_MAX_OUTPUT_TOKENS", "SOFIA_BRAIN_MAX_OUTPUT_TOKENS");
}

export function runTokenBudget(): number {
  return optionalPositiveIntEnv("SOFIA_BRAIN_MAX_TOKENS") ?? UNLIMITED_TOKENS;
}

export function modelTokenBudget(runBudget: number): number {
  return optionalPositiveIntEnv("SOFIA_BRAIN_MODEL_MAX_TOKENS") ?? runBudget;
}

export function brainContextTokens(): number {
  return optionalPositiveIntEnv("SOFIA_BRAIN_MAX_CONTEXT_TOKENS") ?? DEFAULT_CONTEXT_TOKENS;
}

export function brainOutputTokens(): number {
  return optionalPositiveIntEnv("SOFIA_BRAIN_MAX_OUTPUT_TOKENS") ?? 0;
}

export function brainTimeoutMs(): number {
  return positiveIntEnv("SOFIA_BRAIN_TIMEOUT_MS", DEFAULT_BRAIN_TIMEOUT_MS);
}

export function brainModelTimeoutMs(): number {
  return positiveIntEnv("SOFIA_BRAIN_MODEL_TIMEOUT_MS", DEFAULT_PROVIDER_TIMEOUT_MS);
}

export function providerTimeoutMs(): number {
  return positiveIntEnv("SOFIA_MODEL_TIMEOUT_MS", DEFAULT_PROVIDER_TIMEOUT_MS);
}

export function anthropicMaxTokens(explicitCap?: number): number {
  if (explicitCap && explicitCap > 0) return explicitCap;
  return optionalPositiveIntEnv("SOFIA_ANTHROPIC_MAX_TOKENS") ?? DEFAULT_ANTHROPIC_MAX_TOKENS;
}

export function emptyOutputRetryLimit(): number {
  return optionalNonNegativeIntEnv("SOFIA_MODEL_EMPTY_OUTPUT_RETRIES") ?? DEFAULT_EMPTY_OUTPUT_RETRIES;
}

export function jobLeaseMs(): number {
  return positiveIntEnv("SOFIA_JOB_LEASE_MS", DEFAULT_JOB_LEASE_MS, 1_000);
}

export function reasoningEffort(): string | undefined {
  const value = process.env.SOFIA_MODEL_REASONING_EFFORT?.trim().toLowerCase();
  if (!value) return undefined;
  return /^[a-z][a-z0-9_-]{0,31}$/.test(value) ? value : undefined;
}

export function packingOutputHeadroom(outputCap: number | undefined, contextWindow: number): number {
  if (outputCap && outputCap > 0) return Math.min(outputCap, Math.max(1, contextWindow - 1));
  return Math.min(PACKING_OUTPUT_HEADROOM_TOKENS, Math.max(1, Math.floor(contextWindow / 4)));
}

export function isLengthFinishReason(reason: string | null | undefined): boolean {
  if (!reason) return false;
  const normalized = reason.trim().toLowerCase();
  return normalized === "length" || normalized === "max_tokens";
}

export const DIRECT_ANSWER_RECOVERY_INSTRUCTION =
  "Answer directly now and keep any internal reasoning brief. Return only the required final output format. Do not stop with empty content.";
