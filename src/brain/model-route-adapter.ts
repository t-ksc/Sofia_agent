import type { ModelProvider, ModelRequest, ModelResponse, ModelRoute, TaskKind } from "../models/types.js";
import { routeContextWindow, routeOutputCap } from "./inference-limits.js";
import { MeteredProviderError, type InternalRoute, type PackedPrompt, type PreparedCall, type ProviderReply } from "./token-aware-gateway.js";

/**
 * Tokenizer-independent admission estimate (not a mathematical upper bound).
 * UTF-8 byte length is not a token count: it multiplies Thai/CJK text by
 * roughly 3. Estimate ASCII at 1 token per 3 characters and non-ASCII at
 * 1 token per code point. Provider-reported usage remains authoritative.
 * When no owner output cap is configured, usage above the reservation is
 * settled and logged rather than treated as a hard failure.
 */
const IMAGE_TOKEN_ESTIMATE = 1_200;

function stripImagePayloads(value: unknown, images: { count: number }): unknown {
  if (Array.isArray(value)) return value.map((item) => stripImagePayloads(item, images));
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.base64 === "string" && typeof record.mediaType === "string") {
      images.count += 1;
      return { mediaType: record.mediaType, base64: "[image]" };
    }
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [key, stripImagePayloads(item, images)]));
  }
  return value;
}

export function estimatePromptTokensUpperBound(value: unknown): number {
  const images = { count: 0 };
  const sanitized = stripImagePayloads(value, images);
  const characters = Array.from(JSON.stringify(sanitized));
  const nonAscii = characters.filter((character) => character.codePointAt(0)! > 0x7f).length;
  const ascii = characters.length - nonAscii;
  return Math.ceil(ascii / 3) + nonAscii + images.count * IMAGE_TOKEN_ESTIMATE;
}

function taskKindForPhase(phase: string): TaskKind {
  switch (phase) {
    case "implement":
    case "diagnose":
      return "coding";
    case "understand":
    case "plan":
    case "review":
      return "analysis";
    default:
      return "general";
  }
}

function parsePhase(prompt: PackedPrompt): string {
  const state = prompt.core.state;
  if (state && typeof state === "object" && "phase" in state) {
    const phase = (state as { phase?: unknown }).phase;
    if (typeof phase === "string") return phase;
  }
  return "implement";
}

class TruncatedStructuredOutputError extends Error {
  constructor() {
    super("Model returned truncated Brain output");
    this.name = "TruncatedStructuredOutputError";
  }
}

function scanBalancedJson(text: string, start: number): number | "truncated" | undefined {
  const opener = text[start];
  if (opener !== "{" && opener !== "[") return undefined;
  const stack: string[] = [opener];
  let inString = false;
  let escaped = false;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === "{" || char === "[") stack.push(char);
    else if (char === "}" || char === "]") {
      const open = stack.pop();
      if ((char === "}" && open !== "{") || (char === "]" && open !== "[")) return undefined;
      if (stack.length === 0) return index;
    }
  }
  return "truncated";
}

function jsonLooksTruncated(text: string): boolean {
  for (let start = 0; start < text.length; start += 1) {
    const char = text[start];
    if (char !== "{" && char !== "[") continue;
    return scanBalancedJson(text, start) === "truncated";
  }
  return false;
}

function extractJsonObject(text: string): Record<string, unknown> | undefined {
  // Ignore malformed JSON examples in provider reasoning and scan later objects.
  // If the first structural JSON value never closes, the payload is truncated:
  // do not salvage a nested object and pretend the Brain response completed.
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    const end = scanBalancedJson(text, start);
    if (end === "truncated") throw new TruncatedStructuredOutputError();
    if (end === undefined) continue;
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Keep scanning for a later complete object.
    }
  }
  return undefined;
}

function parseStructured(value: unknown): unknown {
  if (value && typeof value === "object" && !Array.isArray(value)) return value;
  if (typeof value !== "string") throw new Error("Brain response must be a JSON object");
  const text = value.replace(/^\uFEFF/, "").trim();
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      const fence = String.fromCharCode(96).repeat(3);
      const unwrapped = text.replace(new RegExp("^" + fence + "(?:json)?\\s*", "i"), "").replace(new RegExp("\\s*" + fence + "$"), "").trim();
      try {
        parsed = JSON.parse(unwrapped);
      } catch {
        if (jsonLooksTruncated(unwrapped)) throw new TruncatedStructuredOutputError();
        const document = extractJsonObject(unwrapped);
        if (!document) throw new Error("No complete JSON object");
        parsed = document;
      }
    }
    for (let depth = 0; typeof parsed === "string" && depth < 2; depth += 1) parsed = JSON.parse(parsed.trim());
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Brain response must be a JSON object");
    return parsed;
  } catch (error) {
    if (error instanceof TruncatedStructuredOutputError) throw error;
    throw new Error("Model returned non-JSON Brain output");
  }
}

function looksLikeBrainStructuredObject(value: Record<string, unknown>): boolean {
  return typeof value.strategy === "string"
    || Array.isArray(value.steps)
    || typeof value.objective === "string"
    || typeof value.response === "string"
    || value.mode === "conversation"
    || value.mode === "action"
    || (typeof value.tool === "string" && value.input !== undefined && typeof value.input === "object" && value.input !== null && !Array.isArray(value.input));
}

function structuredFromNativeToolCalls(toolCalls: ModelResponse["toolCalls"]): unknown {
  if (!toolCalls?.length) throw new Error("Model returned non-JSON Brain output");
  if (toolCalls.length !== 1) throw new Error("Model returned ambiguous native tool calls");
  const input = toolCalls[0]?.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Model returned a native tool call without a JSON object");
  }
  if (!looksLikeBrainStructuredObject(input)) {
    throw new Error("Native tool call is not a Brain structured response");
  }
  return input;
}

function parseProviderReply(response: ModelResponse): unknown {
  try {
    return parseStructured(response.text);
  } catch (error) {
    if (error instanceof TruncatedStructuredOutputError) throw error;
    if (typeof response.text === "string" && jsonLooksTruncated(response.text.replace(/^\uFEFF/, "").trim())) {
      throw new TruncatedStructuredOutputError();
    }
    if (response.toolCalls?.length) return structuredFromNativeToolCalls(response.toolCalls);
    throw error;
  }
}

export interface InternalRouteAdapterOptions {
  modelProvider: ModelProvider;
  route: ModelRoute;
  taskKind?: TaskKind;
}

export function createInternalRoute(
  options: InternalRouteAdapterOptions,
): InternalRoute {
  const { modelProvider, route } = options;

  return {
    id: route.id,
    budgetKey: route.providerId ?? route.id,
    qualityTier: Math.max(1, Math.round(route.qualityWeight)),
    capabilities: route.capabilities,
    contextWindow: routeContextWindow(route.id),
    maxOutputTokens: routeOutputCap(route.id) ?? 0,
    hardOutputCap: true,

    prepare(prompt: PackedPrompt): PreparedCall {
      const phase = parsePhase(prompt);
      const kind = options.taskKind ?? taskKindForPhase(phase);
      const request: ModelRequest = {
        task: prompt.core.task,
        kind,
        step: 1,
        context: JSON.stringify({
          phase,
          instructions: prompt.core.instructions,
          acceptanceCriteria: prompt.core.acceptanceCriteria,
          state: prompt.core.state,
          evidence: prompt.evidence,
        }),
        tools: prompt.core.toolSchemas as ModelRequest["tools"],
        ...(prompt.images?.length ? { images: prompt.images.map((image) => ({ ...image })) } : {}),
      };

      return {
        inputTokensUpperBound: estimatePromptTokensUpperBound(request),
        invoke: async ({ signal, maxOutputTokens, recoverTruncated }): Promise<ProviderReply> => {
          const response = await modelProvider.generate(request, route, {
            signal,
            ...(maxOutputTokens > 0 ? { maxOutputTokens } : {}),
            ...(recoverTruncated ? { recoverTruncated: true } : {}),
          });

          if (!response.usage) {
            throw new Error("Provider did not return token usage");
          }

          // A length/max-token stop means the structured object may be
          // truncated. Do not attempt to parse partial JSON; account for the
          // known usage and let the gateway select another approved route.
          if (response.finishReason === "length" || response.finishReason === "max_tokens") {
            throw new MeteredProviderError(response.usage, "provider_output_truncated");
          }

          let value: unknown;
          try {
            value = parseProviderReply(response);
          } catch (error) {
            // The provider already reported usage, so the gateway can safely
            // account for this malformed response and try an eligible fallback.
            // Truncated payloads stay classified as truncated even when the
            // provider omitted finish_reason; never salvage a nested object.
            throw new MeteredProviderError(
              response.usage,
              error instanceof TruncatedStructuredOutputError ? "provider_output_truncated" : "provider_invalid_response",
            );
          }

          return {
            value,
            usage: response.usage,
            finishReason: "complete",
          };
        },
      };
    },
  };
}
