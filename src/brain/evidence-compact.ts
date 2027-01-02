/**
 * Evidence compaction for tool/browser output that is handed to the model.
 *
 * The owner requires that Sofia can read complete structured data (for example an
 * Open-Meteo JSON response) instead of a blind head-cut. Limits here exist only as a
 * memory-safety ceiling; ordinary API responses and page text pass through intact.
 */
export const EVIDENCE_MAX_CHARS = 200_000;

export interface CompactedEvidence {
  text: string;
  truncated: boolean;
}

const BOILERPLATE_TAGS = /<(script|style|noscript|svg|template|head)\b[^>]*>[\s\S]*?<\/\1>/gi;

function stripHtmlBoilerplate(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(BOILERPLATE_TAGS, " ")
    .replace(/<\/?(?:nav|footer|header|aside)\b[^>]*>/gi, "\n")
    .replace(/<br\s*\/?>|<\/(?:p|div|li|tr|h[1-6]|section|article)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();
}

function looksLikeHtml(text: string): boolean {
  return /<(?:html|body|div|script|head|pre|span|p)\b/i.test(text.slice(0, 5_000));
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed || !/^[[{"]/.test(trimmed)) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** Minify JSON embedded as a string (for example a JSON API body read from a browser page). */
function normalizeEmbedded(value: unknown): unknown {
  if (typeof value === "string") {
    const inner = parseJson(value);
    if (inner !== undefined && typeof inner === "object" && inner !== null) return normalizeEmbedded(inner);
    return value;
  }
  if (Array.isArray(value)) return value.map(normalizeEmbedded);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, normalizeEmbedded(item)]));
  }
  return value;
}

function mapJson(value: unknown, fn: (leaf: unknown, kind: "string" | "array" | "other") => unknown): unknown {
  if (typeof value === "string") return fn(value, "string");
  if (Array.isArray(value)) return (fn(value, "array") as unknown[]).map((item) => mapJson(item, fn));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, mapJson(item, fn)]));
  }
  return value;
}

/**
 * Compact a JSON document while keeping every key and, as far as possible, every value.
 * Steps: minify, shorten very long string leaves, then thin very long arrays by keeping
 * the head, the tail and evenly spaced samples (with an omission marker).
 */
function compactJsonDocument(document: unknown, max: number): CompactedEvidence {
  let current = normalizeEmbedded(document);
  let text = JSON.stringify(current) ?? "";
  // Minifying or unwrapping embedded JSON loses no fields or values.
  if (text.length <= max) return { text, truncated: false };
  for (const stringCap of [20_000, 8_000, 2_000, 500]) {
    current = mapJson(current, (leaf, kind) => kind === "string" && (leaf as string).length > stringCap
      ? (leaf as string).slice(0, stringCap) + "…[+" + ((leaf as string).length - stringCap) + " chars]"
      : leaf);
    text = JSON.stringify(current) ?? "";
    if (text.length <= max) return { text, truncated: true };
  }
  for (const keep of [400, 200, 100, 50, 20, 8]) {
    current = mapJson(current, (leaf, kind) => {
      if (kind !== "array") return leaf;
      const array = leaf as unknown[];
      if (array.length <= keep) return array;
      const head = Math.ceil(keep / 2);
      const tail = Math.floor(keep / 4);
      const middleCount = keep - head - tail;
      const middle: unknown[] = [];
      const span = array.length - head - tail;
      for (let index = 0; index < middleCount; index += 1) {
        middle.push(array[head + Math.floor((index + 0.5) * span / Math.max(1, middleCount))]);
      }
      return [
        ...array.slice(0, head),
        "…[" + (array.length - keep) + " of " + array.length + " items omitted]…",
        ...middle,
        ...array.slice(array.length - tail),
      ];
    });
    text = JSON.stringify(current) ?? "";
    if (text.length <= max) return { text, truncated: true };
  }
  return { text: text.slice(0, max), truncated: true };
}

/**
 * Compact text evidence to at most max characters without blind head-cuts:
 * JSON keeps its fields and values, HTML loses scripts/styles/markup first, and plain
 * text keeps both its beginning and its end.
 */
export function compactEvidenceText(raw: string, max = EVIDENCE_MAX_CHARS): CompactedEvidence {
  if (raw.length <= max) return { text: raw, truncated: false };
  const document = parseJson(raw);
  if (document !== undefined && typeof document === "object" && document !== null) {
    return compactJsonDocument(document, max);
  }
  let text = raw;
  if (looksLikeHtml(raw)) {
    text = stripHtmlBoilerplate(raw);
    const embedded = parseJson(text);
    if (embedded !== undefined && typeof embedded === "object" && embedded !== null) return compactJsonDocument(embedded, max);
    if (text.length <= max) return { text, truncated: false };
  }
  const marker = "\n…[middle omitted to fit memory-safety limit]…\n";
  const head = Math.floor((max - marker.length) * 0.6);
  const tail = Math.max(0, max - marker.length - head);
  return { text: text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : ""), truncated: true };
}

/** Compact a tool result for an observation preview. */
export function compactEvidenceValue(value: unknown, max = EVIDENCE_MAX_CHARS): CompactedEvidence {
  let text: string;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  text ??= String(value);
  if (text.length <= max) return { text, truncated: false };
  if (value && typeof value === "object") return compactJsonDocument(value, max);
  return compactEvidenceText(text, max);
}
