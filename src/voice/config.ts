import { loadModelConfigFromEnv } from "../models/config.js";

export interface SpeechProviderConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface DiscordVoiceRuntimeConfig {
  open: boolean;
  autoLeave: boolean;
  silenceMs: number;
  minUtteranceMs: number;
  maxUtteranceMs: number;
  spokenWaitMs: number;
  speechProvider?: "openai-compatible" | "huggingface" | "local";
  localSttModel?: string;
  hfToken?: string;
  hfSttModel?: string;
  hfTtsModel?: string;
  hfSttLanguage?: string;
  ttsFallback?: "edge" | "none";
  stt: SpeechProviderConfig;
  tts: SpeechProviderConfig & { voice: string };
}

function firstEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return "";
}

function integerEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(name + " must be an integer between " + min + " and " + max + ".");
  }
  return value;
}

function normalizeSpeechBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("Speech provider base URL must be an absolute HTTP(S) URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Speech provider base URL must use HTTP or HTTPS.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Speech provider base URL must not contain credentials, query parameters, or a fragment.");
  }
  return value.replace(/\/+$/, "");
}

function defaultModelEndpoint(): { baseUrl: string; apiKey: string } | undefined {
  try {
    const config = loadModelConfigFromEnv();
    const provider = config.providers.fast ?? Object.values(config.providers)[0];
    if (!provider?.baseUrl || !provider.apiKey) return undefined;
    return { baseUrl: provider.baseUrl, apiKey: provider.apiKey };
  } catch {
    const baseUrl = firstEnv("SOFIA_BASE_URL", "BASE_URL", "OPENROUTER_BASE_URL");
    const apiKey = firstEnv("SOFIA_PROVIDER_API_KEY", "API_KEY", "OPENROUTER_API_KEY", "SOFIA_API_KEY");
    if (!baseUrl || !apiKey) return undefined;
    return { baseUrl: normalizeSpeechBaseUrl(baseUrl), apiKey };
  }
}

/**
 * Default Sofia to a natural female TTS voice that can speak Thai.
 * Operators can still override with SOFIA_TTS_VOICE.
 */
export function defaultFemaleTtsVoice(baseUrl: string, model: string): string {
  const host = (() => {
    try { return new URL(baseUrl).hostname.toLowerCase(); }
    catch { return ""; }
  })();
  const modelName = model.trim().toLowerCase();
  if (host.includes("azure") || host.includes("microsoft.com") || modelName.includes("neural")) return "th-TH-PremwadeeNeural";
  if (host.includes("googleapis.com") || host.includes("generativelanguage.googleapis.com")) {
    return modelName.includes("gemini") ? "Kore" : "th-TH-Standard-A";
  }
  return "nova";
}

function resolveSpeechProvider(
  prefix: "SOFIA_STT" | "SOFIA_TTS",
  defaultModel: string,
): SpeechProviderConfig {
  const fallback = defaultModelEndpoint();
  const baseUrl = firstEnv(prefix + "_BASE_URL") || fallback?.baseUrl || "";
  const apiKey = firstEnv(prefix + "_API_KEY") || fallback?.apiKey || "";
  const model = firstEnv(prefix + "_MODEL") || defaultModel;
  if (!baseUrl || !apiKey) {
    throw new Error(prefix + "_BASE_URL and " + prefix + "_API_KEY are required unless the main Sofia model endpoint is configured.");
  }
  return { baseUrl: normalizeSpeechBaseUrl(baseUrl), apiKey, model };
}

export function loadDiscordVoiceRuntimeConfig(options: {
  speechProvider?: "openai-compatible" | "huggingface" | "local";
} = {}): DiscordVoiceRuntimeConfig {
  const hfToken = firstEnv("HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "HUGGING_FACE_HUB_TOKEN");
  const requested = process.env.SOFIA_SPEECH_PROVIDER?.trim().toLowerCase();
  const speechProvider = options.speechProvider
    ?? (requested === "local" ? "local" : requested === "huggingface" || requested === "hf" ? "huggingface" : "openai-compatible");
  const fallbackRaw = process.env.SOFIA_TTS_FALLBACK?.trim().toLowerCase();
  const ttsFallback = fallbackRaw === "none" || fallbackRaw === "off" || fallbackRaw === "false"
    ? "none"
    : fallbackRaw === "edge" || speechProvider === "huggingface" || speechProvider === "local"
      ? "edge"
      : "none";
  const hfSttModel = firstEnv("SOFIA_HF_STT_MODEL") || "openai/whisper-large-v3-turbo";
  const hfTtsModel = firstEnv("SOFIA_HF_TTS_MODEL") || "facebook/mms-tts-tha";
  const hfSttLanguage = firstEnv("SOFIA_HF_STT_LANGUAGE") || "th";
  if (speechProvider === "huggingface" && !hfToken) {
    // Local STT can still run if Hugging Face credentials are missing.
  }
  const localSttModel = firstEnv("SOFIA_LOCAL_STT_MODEL") || "base-q5_1";
  const openai = speechProvider === "huggingface" || speechProvider === "local"
    ? {
        stt: { baseUrl: "https://router.huggingface.co/v1", apiKey: hfToken || "local", model: hfSttModel },
        tts: {
          baseUrl: "https://router.huggingface.co/v1",
          apiKey: hfToken || "local",
          model: hfTtsModel,
          voice: firstEnv("SOFIA_TTS_VOICE") || "th-TH-PremwadeeNeural",
        },
      }
    : {
        stt: resolveSpeechProvider("SOFIA_STT", "whisper-1"),
        tts: (() => {
          const tts = resolveSpeechProvider("SOFIA_TTS", "tts-1");
          return {
            ...tts,
            voice: firstEnv("SOFIA_TTS_VOICE") || defaultFemaleTtsVoice(tts.baseUrl, tts.model),
          };
        })(),
      };
  return {
    open: process.env.SOFIA_VOICE_OPEN?.trim().toLowerCase() === "true",
    autoLeave: process.env.SOFIA_VOICE_AUTO_LEAVE?.trim().toLowerCase() !== "false",
    silenceMs: integerEnv("SOFIA_VOICE_SILENCE_MS", 800, 200, 5_000),
    minUtteranceMs: integerEnv("SOFIA_VOICE_MIN_UTTERANCE_MS", 400, 100, 5_000),
    maxUtteranceMs: integerEnv("SOFIA_VOICE_MAX_UTTERANCE_MS", 20_000, 1_000, 60_000),
    spokenWaitMs: integerEnv("SOFIA_VOICE_SPOKEN_WAIT_MS", 6_000, 500, 30_000),
    speechProvider,
    localSttModel,
    hfToken,
    hfSttModel,
    hfTtsModel,
    hfSttLanguage,
    ttsFallback,
    stt: openai.stt,
    tts: openai.tts,
  };
}

export function isDiscordVoiceRuntimeConfigured(): boolean {
  try {
    loadDiscordVoiceRuntimeConfig();
    return true;
  } catch {
    return false;
  }
}
