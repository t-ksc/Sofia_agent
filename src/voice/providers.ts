import { loadDiscordVoiceRuntimeConfig, type DiscordVoiceRuntimeConfig } from "./config.js";
import { EdgeTextToSpeech, EDGE_THAI_FEMALE_VOICE } from "./edge-speech.js";
import { HuggingFaceSpeechToText, HuggingFaceTextToSpeech } from "./hf-speech.js";
import { LocalWhisperSpeechToText, localSttModelId } from "./local-stt.js";
import { OpenAiCompatibleSpeechToText, OpenAiCompatibleTextToSpeech } from "./openai-speech.js";
import { probeSpeechToText, probeTextToSpeech, type SpeechProbeResult } from "./probe.js";
import { clearHuggingFaceTtsFailure, huggingFaceTtsRecentlyFailed, markHuggingFaceTtsUnavailable } from "./tts-cache.js";
import type { SpeechToTextProvider, TextToSpeechProvider, VoiceAudioOutput } from "./workflow.js";

export type SpeechProviderName = "openai-compatible" | "huggingface" | "edge" | "local";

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

export function requestedSpeechProvider(): "huggingface" | "openai-compatible" | "local" | "auto" {
  const value = process.env.SOFIA_SPEECH_PROVIDER?.trim().toLowerCase();
  if (value === "huggingface" || value === "hf") return "huggingface";
  if (value === "local") return "local";
  if (value === "openai" || value === "openai-compatible") return "openai-compatible";
  return "auto";
}

export function ttsFallbackMode(): "edge" | "none" {
  const value = process.env.SOFIA_TTS_FALLBACK?.trim().toLowerCase();
  if (value === "none" || value === "off" || value === "false") return "none";
  if (value === "edge") return "edge";
  const requested = requestedSpeechProvider();
  return requested === "huggingface" || requested === "local" || huggingFaceToken() ? "edge" : "none";
}

export class FallbackTextToSpeech implements TextToSpeechProvider {
  constructor(
    private readonly primary: TextToSpeechProvider,
    private readonly fallback: TextToSpeechProvider,
    private readonly onFallback: () => void,
  ) {}

  async synthesize(text: string, signal: AbortSignal): Promise<VoiceAudioOutput> {
    if (huggingFaceTtsRecentlyFailed()) {
      return this.fallback.synthesize(text, signal);
    }
    try {
      return await this.primary.synthesize(text, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      markHuggingFaceTtsUnavailable();
      this.onFallback();
      return this.fallback.synthesize(text, signal);
    }
  }
}

function edgeVoice(config: DiscordVoiceRuntimeConfig): string {
  return config.tts.voice.includes("Neural") ? config.tts.voice : EDGE_THAI_FEMALE_VOICE;
}

export function createSpeechProviders(config: DiscordVoiceRuntimeConfig): ResolvedSpeechRuntime {
  const edge = new EdgeTextToSpeech(edgeVoice(config));
  if (config.speechProvider === "local") {
    const model = localSttModelId(config.localSttModel);
    return {
      config,
      speechToText: new LocalWhisperSpeechToText({ model }),
      textToSpeech: edge,
      sttProvider: "local",
      ttsProvider: "edge",
    };
  }
  if (config.speechProvider === "huggingface") {
    const hf = {
      token: config.hfToken ?? "",
      sttModel: config.hfSttModel ?? "openai/whisper-large-v3-turbo",
      ttsModel: config.hfTtsModel ?? "facebook/mms-tts-tha",
      language: config.hfSttLanguage ?? "th",
      ttsVoice: config.tts.voice,
    };
    const hfTts = new HuggingFaceTextToSpeech(hf);
    const useEdge = config.ttsFallback === "edge";
    const skipHfTts = useEdge && huggingFaceTtsRecentlyFailed();
    return {
      config,
      speechToText: new HuggingFaceSpeechToText(hf),
      textToSpeech: skipHfTts
        ? edge
        : useEdge
          ? new FallbackTextToSpeech(hfTts, edge, () => console.log("voice.tts.using edge voice=" + edgeVoice(config)))
          : hfTts,
      sttProvider: "huggingface",
      ttsProvider: skipHfTts ? "edge" : "huggingface",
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

function hfSttShouldFallBack(status: number): boolean {
  return status === 0 || status === 401 || status === 402 || status === 403 || status === 404 || status >= 500;
}

export async function resolveDiscordSpeechRuntime(options: {
  fetchImpl?: typeof fetch;
  probeOpenAi?: boolean;
} = {}): Promise<ResolvedSpeechRuntime> {
  const requested = requestedSpeechProvider();
  const token = huggingFaceToken();
  let provider: "huggingface" | "openai-compatible" | "local" =
    requested === "local" ? "local" : requested === "huggingface" ? "huggingface" : "openai-compatible";
  if (requested === "auto" && token) {
    try {
      const openai = loadDiscordVoiceRuntimeConfig({ speechProvider: "openai-compatible" });
      const stt = await probeSpeechToText(openai.stt, options.fetchImpl);
      const tts = await probeTextToSpeech(openai.tts, options.fetchImpl);
      if (!stt.available || !tts.available) provider = "huggingface";
    } catch {
      provider = "huggingface";
    }
  }
  if (provider === "huggingface") {
    const hfConfig = loadDiscordVoiceRuntimeConfig({ speechProvider: "huggingface" });
    const sttProbe = await probeSpeechToText(hfConfig.stt, options.fetchImpl);
    if (hfSttShouldFallBack(sttProbe.status) || !token) {
      provider = "local";
    } else {
      const ttsProbe = await probeTextToSpeech(hfConfig.tts, options.fetchImpl);
      if (!ttsProbe.available) markHuggingFaceTtsUnavailable();
      else clearHuggingFaceTtsFailure();
    }
  }
  const config = loadDiscordVoiceRuntimeConfig({ speechProvider: provider });
  const runtime = createSpeechProviders(config);
  if (runtime.sttProvider === "local") {
    console.log("voice.stt.using local model=" + localSttModelId(config.localSttModel));
  } else {
    console.log("voice.stt.using " + runtime.sttProvider);
  }
  if (runtime.ttsProvider === "edge") {
    console.log("voice.tts.using edge voice=" + edgeVoice(config));
  } else {
    console.log("voice.tts.using " + runtime.ttsProvider);
  }
  return runtime;
}

export async function probeResolvedSpeech(runtime: ResolvedSpeechRuntime, fetchImpl: typeof fetch = fetch): Promise<{
  stt: SpeechProbeResult;
  tts: SpeechProbeResult;
}> {
  if (runtime.sttProvider === "local") {
    return {
      stt: { available: true, status: 200, provider: "local" },
      tts: { available: true, status: 200, provider: runtime.ttsProvider },
    };
  }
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
      markHuggingFaceTtsUnavailable();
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
