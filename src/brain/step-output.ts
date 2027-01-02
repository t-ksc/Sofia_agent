const STEP_REF_PATTERNS: readonly RegExp[] = [
  /\{\{\s*steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)\s*\}\}/g,
  /\$\{\s*steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)\s*\}/g,
  /\$steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)/g,
  /(?<![\w$])steps\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_.-]+)/g,
];

export const STEP_OUTPUT_REFERENCE_SYNTAX =
  "Reference prior step outputs with {{steps.<stepId>.<field>}}. Also accepted: $steps.<stepId>.<field>, ${steps.<stepId>.<field>}, and steps.<stepId>.<field>. Nested fields such as pageId are supported. Browser tools may omit pageId; unresolved page references fall back to the active page.";

function readPath(value: unknown, path: string): unknown {
  let current = value;
  for (const part of path.split(".")) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function lookupStepField(outputs: ReadonlyMap<string, unknown>, stepId: string, field: string): unknown {
  if (!outputs.has(stepId)) return undefined;
  return readPath(outputs.get(stepId), field);
}

function interpolateString(value: string, outputs: ReadonlyMap<string, unknown>): unknown {
  const trimmed = value.trim();
  for (const pattern of STEP_REF_PATTERNS) {
    pattern.lastIndex = 0;
    const exact = new RegExp("^(?:" + pattern.source + ")$");
    const match = exact.exec(trimmed);
    if (match) {
      const resolved = lookupStepField(outputs, match[1]!, match[2]!);
      return resolved === undefined ? value : resolved;
    }
  }

  let next = value;
  for (const pattern of STEP_REF_PATTERNS) {
    next = next.replace(pattern, (whole, stepId: string, field: string) => {
      const resolved = lookupStepField(outputs, stepId, field);
      return resolved === undefined ? whole : String(resolved);
    });
  }
  return next;
}

export function interpolateStepInputs(value: unknown, outputs: ReadonlyMap<string, unknown>): unknown {
  if (typeof value === "string") return interpolateString(value, outputs);
  if (Array.isArray(value)) return value.map((item) => interpolateStepInputs(item, outputs));
  if (value && typeof value === "object") {
    const next: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      next[key] = interpolateStepInputs(child, outputs);
    }
    return next;
  }
  return value;
}

export function looksLikeUnresolvedStepReference(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return /(?:\{\{\s*)?\$?\{?steps\.[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+\}?\}?/.test(value);
}

export function restoreStepOutputsFromObservations(
  observations: ReadonlyArray<{ stepId: string; preview: string; ok: boolean }>,
): Map<string, unknown> {
  const outputs = new Map<string, unknown>();
  for (const observation of observations) {
    if (!observation.ok) continue;
    try {
      outputs.set(observation.stepId, JSON.parse(observation.preview));
    } catch {
      outputs.set(observation.stepId, observation.preview);
    }
  }
  return outputs;
}
