import { loadDiscordVoiceRuntimeConfig, type DiscordVoiceRuntimeConfig } from "./config.js";
import { EdgeTextToSpeech } from "./edge-speech.js";
import { HuggingFaceSpeechToText, HuggingFaceTextToSpeech } from "./hf-speech.js";
import { OpenAiCompatibleSpeechToText, OpenAiCompatibleTextToSpeech } from "./openai-speech.js";
import { probeSpeechToText, probeTextToSpeech, type SpeechProbeResult } from "./probe.js";
import type { SpeechToTextProvider, TextToSpeechProvider, VoiceAudioOutput } from "./workflow.js";

export type SpeechProviderName = "openai-compatible" | "huggingface" | "edge";

export interface ResolvedSpeechRuntime {
  config: DiscordVoiceRuntimeConfig;
  speechToText: SpeechToTextProvider;
  textToSpeech: TextToSpeechProvider;
  sttProvider: SpeechProviderName;
  ttsProvider: SpeechProviderName;
}

function firstEnv(...names: string[]): string {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return "";
}

export function huggingFaceToken(): string {
  return firstEnv("HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "HUGGING_FACE_HUB_TOKEN");
}

export function requestedSpeechProvider(): "huggingface" | "openai-compatible" | "auto" {
  const value = process.env.SOFIA_SPEECH_PROVIDER?.trim().toLowerCase();
  if (value === "huggingface" || value === "hf") return "huggingface";
  if (value === "openai" || value === "openai-compatible") return "openai-compatible";
  return "auto";
}

export function ttsFallbackMode(): "edge" | "none" {
  const value = process.env.SOFIA_TTS_FALLBACK?.trim().toLowerCase();
  if (value === "none" || value === "off" || value === "false") return "none";
  if (value === "edge") return "edge";
  return requestedSpeechProvider() === "huggingface" || huggingFaceToken() ? "edge" : "none";
}

export class FallbackTextToSpeech implements TextToSpeechProvider {
  constructor(
    private readonly primary: TextToSpeechProvider,
    private readonly fallback: TextToSpeechProvider,
    private readonly onFallback: () => void,
  ) {}

  async synthesize(text: string, signal: AbortSignal): Promise<VoiceAudioOutput> {
    try {
      return await this.primary.synthesize(text, signal);
    } catch {
      this.onFallback();
      return this.fallback.synthesize(text, signal);
    }
  }
}

export function createSpeechProviders(config: DiscordVoiceRuntimeConfig): ResolvedSpeechRuntime {
  if (config.speechProvider === "huggingface") {
    const hf = {
      token: config.hfToken ?? "",
      sttModel: config.hfSttModel ?? "openai/whisper-large-v3-turbo",
      ttsModel: config.hfTtsModel ?? "facebook/mms-tts-tha",
      language: config.hfSttLanguage ?? "th",
      ttsVoice: config.tts.voice,
    };
    const edge = new EdgeTextToSpeech(config.tts.voice.includes("Neural") ? config.tts.voice : "th-TH-PremwadeeNeural");
    const hfTts = new HuggingFaceTextToSpeech(hf);
    const useEdgeFallback = config.ttsFallback === "edge";
    return {
      config,
      speechToText: new HuggingFaceSpeechToText(hf),
      textToSpeech: useEdgeFallback
        ? new FallbackTextToSpeech(hfTts, edge, () => console.log("voice.tts.using edge"))
        : hfTts,
      sttProvider: "huggingface",
      ttsProvider: "huggingface",
    };
  }
  return {
    config,
    speechToText: new OpenAiCompatibleSpeechToText(config.stt),
    textToSpeech: new OpenAiCompatibleTextToSpeech(config.tts),
    sttProvider: "openai-compatible",
    ttsProvider: "openai-compatible",
  };
}

export async function resolveDiscordSpeechRuntime(options: {
  fetchImpl?: typeof fetch;
  probeOpenAi?: boolean;
} = {}): Promise<ResolvedSpeechRuntime> {
  const requested = requestedSpeechProvider();
  const token = huggingFaceToken();
  let useHuggingFace = requested === "huggingface";
  if (!useHuggingFace && requested === "auto" && token) {
    try {
      const openai = loadDiscordVoiceRuntimeConfig({ speechProvider: "openai-compatible" });
      const stt = await probeSpeechToText(openai.stt, options.fetchImpl);
      const tts = await probeTextToSpeech(openai.tts, options.fetchImpl);
      useHuggingFace = !stt.available || !tts.available;
    } catch {
      useHuggingFace = true;
    }
  }
  const config = loadDiscordVoiceRuntimeConfig({
    speechProvider: useHuggingFace ? "huggingface" : "openai-compatible",
  });
  return createSpeechProviders(config);
}

export async function probeResolvedSpeech(runtime: ResolvedSpeechRuntime, fetchImpl: typeof fetch = fetch): Promise<{
  stt: SpeechProbeResult;
  tts: SpeechProbeResult;
}> {
  if (runtime.sttProvider === "huggingface") {
    const stt = await probeSpeechToText(
      { baseUrl: "https://router.huggingface.co/v1", apiKey: runtime.config.hfToken ?? "", model: runtime.config.hfSttModel ?? "openai/whisper-large-v3-turbo" },
      fetchImpl,
    );
    let tts = await probeTextToSpeech(
      { baseUrl: "https://router.huggingface.co/v1", apiKey: runtime.config.hfToken ?? "", model: runtime.config.hfTtsModel ?? "facebook/mms-tts-tha", voice: runtime.config.tts.voice },
      fetchImpl,
    );
    if (!tts.available && runtime.config.ttsFallback === "edge") {
      console.log("voice.tts.fallback edge");
      tts = { available: true, status: tts.status, provider: "edge" };
    } else {
      tts = { ...tts, provider: "huggingface" };
    }
    return { stt: { ...stt, provider: "huggingface" }, tts };
  }
  const stt = await probeSpeechToText(runtime.config.stt, fetchImpl);
  const tts = await probeTextToSpeech(runtime.config.tts, fetchImpl);
  return {
    stt: { ...stt, provider: "openai-compatible" },
    tts: { ...tts, provider: "openai-compatible" },
  };
}
