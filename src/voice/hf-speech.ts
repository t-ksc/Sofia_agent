import type { SpeechToTextProvider, TextToSpeechProvider, VoiceAudioInput, VoiceAudioOutput } from "./workflow.js";
import { convertAudioForWhisper } from "./ffmpeg-audio.js";

export const HF_SPEECH_BASE_URL = "https://router.huggingface.co/v1";
export const HF_INFERENCE_MODEL_BASE_URL = "https://router.huggingface.co/hf-inference/models";

export interface HuggingFaceSpeechConfig {
  token: string;
  sttModel: string;
  ttsModel: string;
  language: string;
  ttsVoice?: string;
}

function mimeToFilename(mimeType: string): string {
  if (mimeType.includes("wav")) return "speech.wav";
  if (mimeType.includes("mpeg") || mimeType.includes("mp3")) return "speech.mp3";
  if (mimeType.includes("flac")) return "speech.flac";
  return "speech.wav";
}

function sniffAudioMime(bytes: Uint8Array, contentType: string | null): string {
  const header = Buffer.from(bytes.subarray(0, 12)).toString("ascii");
  if (header.startsWith("RIFF")) return "audio/wav";
  if (header.startsWith("fLaC") || header.startsWith("FLAC")) return "audio/flac";
  if (header.startsWith("ID3") || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return "audio/mpeg";
  if (header.startsWith("OggS")) return "audio/ogg";
  if (contentType?.startsWith("audio/")) return contentType.split(";")[0]!.trim();
  return "audio/flac";
}

export class HuggingFaceSpeechToText implements SpeechToTextProvider {
  constructor(
    private readonly config: HuggingFaceSpeechConfig,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly convertAudio: typeof convertAudioForWhisper = convertAudioForWhisper,
  ) {}

  async transcribe(input: VoiceAudioInput, signal: AbortSignal): Promise<string> {
    const converted = await this.convertAudio(input.bytes, input.mimeType);
    const body = new FormData();
    body.set("model", this.config.sttModel);
    body.set("language", this.config.language);
    body.set("file", new Blob([Buffer.from(converted.bytes)], { type: converted.mimeType }), mimeToFilename(converted.mimeType));
    const response = await this.fetchImpl(HF_SPEECH_BASE_URL + "/audio/transcriptions", {
      method: "POST",
      headers: { authorization: "Bearer " + this.config.token },
      body,
      signal,
    });
    if (!response.ok) {
      throw new Error("Hugging Face speech-to-text failed with HTTP " + response.status + ".");
    }
    const payload: unknown = await response.json();
    if (typeof payload === "string") return payload;
    if (payload && typeof payload === "object" && "text" in payload && typeof payload.text === "string") {
      return payload.text;
    }
    throw new Error("Hugging Face speech-to-text returned an unexpected payload.");
  }
}

export class HuggingFaceTextToSpeech implements TextToSpeechProvider {
  constructor(
    private readonly config: HuggingFaceSpeechConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async synthesize(text: string, signal: AbortSignal): Promise<VoiceAudioOutput> {
    const spoken = text.trim();
    if (!spoken) throw new Error("Text-to-speech input must be non-empty.");
    const openai = await this.fetchImpl(HF_SPEECH_BASE_URL + "/audio/speech", {
      method: "POST",
      headers: {
        authorization: "Bearer " + this.config.token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.config.ttsModel,
        input: spoken.slice(0, 4_000),
        ...(this.config.ttsVoice ? { voice: this.config.ttsVoice } : {}),
      }),
      signal,
    });
    if (openai.ok) {
      const bytes = new Uint8Array(await openai.arrayBuffer());
      if (bytes.byteLength === 0) throw new Error("Hugging Face text-to-speech returned empty audio.");
      return { bytes, mimeType: sniffAudioMime(bytes, openai.headers.get("content-type")) };
    }
    const fallback = await this.fetchImpl(HF_INFERENCE_MODEL_BASE_URL + "/" + this.config.ttsModel, {
      method: "POST",
      headers: {
        authorization: "Bearer " + this.config.token,
        "content-type": "application/json",
        accept: "audio/*",
      },
      body: JSON.stringify({ inputs: spoken.slice(0, 4_000) }),
      signal,
    });
    if (!fallback.ok) {
      throw new Error("Hugging Face text-to-speech failed with HTTP " + fallback.status + ".");
    }
    const bytes = new Uint8Array(await fallback.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error("Hugging Face text-to-speech returned empty audio.");
    return { bytes, mimeType: sniffAudioMime(bytes, fallback.headers.get("content-type")) };
  }
}
