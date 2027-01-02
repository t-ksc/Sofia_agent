import type { ComputerAction, ComputerSpeed } from "./types.js";

const ACTION_TYPES = new Set(["click", "type", "key", "scroll", "drag", "wait", "goto", "launch", "tab_switch", "tab_close"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optionalString(value: unknown, max = 2_000): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || trimmed.includes("\0")) return undefined;
  return trimmed;
}

export function parseComputerAction(value: unknown): ComputerAction | undefined {
  const record = asRecord(value);
  if (!record || typeof record.type !== "string" || !ACTION_TYPES.has(record.type)) return undefined;
  if (record.type === "click") {
    const x = finiteNumber(record.x);
    const y = finiteNumber(record.y);
    const selector = optionalString(record.selector, 500);
    const role = optionalString(record.role, 80);
    const name = optionalString(record.name, 200);
    if (x === undefined && y === undefined && !selector && !role && !name) return undefined;
    const button = record.button === "right" || record.button === "middle" ? record.button : "left";
    return { type: "click", ...(x !== undefined ? { x } : {}), ...(y !== undefined ? { y } : {}), ...(selector ? { selector } : {}), ...(role ? { role } : {}), ...(name ? { name } : {}), button };
  }
  if (record.type === "type") {
    const text = typeof record.text === "string" ? record.text : undefined;
    if (text === undefined || text.length > 2_000 || text.includes("\0")) return undefined;
    const selector = optionalString(record.selector, 500);
    return { type: "type", text, ...(selector ? { selector } : {}) };
  }
  if (record.type === "key") {
    const key = optionalString(record.key, 40);
    if (!key) return undefined;
    return { type: "key", key };
  }
  if (record.type === "scroll") {
    return {
      type: "scroll",
      ...(finiteNumber(record.x) !== undefined ? { x: finiteNumber(record.x) } : {}),
      ...(finiteNumber(record.y) !== undefined ? { y: finiteNumber(record.y) } : {}),
      ...(finiteNumber(record.dx) !== undefined ? { dx: finiteNumber(record.dx) } : {}),
      ...(finiteNumber(record.dy) !== undefined ? { dy: finiteNumber(record.dy) } : {}),
    };
  }
  if (record.type === "drag") {
    const fromX = finiteNumber(record.fromX);
    const fromY = finiteNumber(record.fromY);
    const toX = finiteNumber(record.toX);
    const toY = finiteNumber(record.toY);
    if (fromX === undefined || fromY === undefined || toX === undefined || toY === undefined) return undefined;
    return { type: "drag", fromX, fromY, toX, toY };
  }
  if (record.type === "wait") {
    return {
      type: "wait",
      ...(finiteNumber(record.ms) !== undefined ? { ms: Math.min(10_000, Math.max(0, finiteNumber(record.ms)!)) } : {}),
      ...(optionalString(record.selector, 500) ? { selector: optionalString(record.selector, 500) } : {}),
      ...(optionalString(record.text, 200) ? { text: optionalString(record.text, 200) } : {}),
    };
  }
  if (record.type === "goto") {
    const url = optionalString(record.url, 2_000);
    if (!url) return undefined;
    return { type: "goto", url };
  }
  if (record.type === "tab_switch") {\n    const index = finiteNumber(record.index);\n    if (index === undefined || !Number.isInteger(index) || index < 0 || index > 49) return undefined;\n    return { type: "tab_switch", index };\n  }\n  if (record.type === "tab_close") {\n    const index = finiteNumber(record.index);\n    if (index !== undefined && (!Number.isInteger(index) || index < 0 || index > 49)) return undefined;\n    return { type: "tab_close", ...(index !== undefined ? { index } : {}) };\n  }\n  const applicationId = optionalString(record.applicationId, 80);
  if (!applicationId) return undefined;
  return { type: "launch", applicationId };
}

export function parseActionBatch(value: unknown, speed: ComputerSpeed, batchSize: number): ComputerAction[] {
  const record = asRecord(value);
  const raw = Array.isArray(value) ? value : Array.isArray(record?.actions) ? record!.actions : [];
  const actions: ComputerAction[] = [];
  for (const item of raw) {
    const action = parseComputerAction(item);
    if (action) actions.push(action);
    if (actions.length >= batchSize) break;
  }
  void speed;
  return actions;
}

export function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() || trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) {
    const arrayStart = candidate.indexOf("[");
    const arrayEnd = candidate.lastIndexOf("]");
    if (arrayStart >= 0 && arrayEnd > arrayStart) return JSON.parse(candidate.slice(arrayStart, arrayEnd + 1));
    throw new Error("Model did not return JSON.");
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

const URL_PATTERN = /https?:\/\/[^\s<>"']+/i;

export function firstObviousAction(task: string): ComputerAction | undefined {
  const url = URL_PATTERN.exec(task)?.[0];
  if (url) return { type: "goto", url };
  if (/(?:open|launch|เปิด)\s+(?:the\s+)?(?:browser|chrome|chromium|เบราว์เซอร์)/i.test(task)) {
    return { type: "launch", applicationId: "chromium" };
  }
  if (/(?:open|launch|เปิด)\s+(?:the\s+)?(?:terminal|เทอร์มินัล)/i.test(task)) {
    return { type: "launch", applicationId: "terminal" };
  }
  if (/(?:open|launch|เปิด)\s+(?:the\s+)?(?:files?|file manager|ไฟล์)/i.test(task)) {
    return { type: "launch", applicationId: "files" };
  }
  return undefined;
}
