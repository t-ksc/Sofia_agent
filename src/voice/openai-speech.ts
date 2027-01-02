import type { SpeechToTextProvider, TextToSpeechProvider, VoiceAudioInput, VoiceAudioOutput } from "./workflow.js";
import type { SpeechProviderConfig } from "./config.js";

function speechUrl(baseUrl: string, path: string): string {
  return baseUrl.replace(/\/+$/, "") + path;
}

function mimeToFilename(mimeType: string): string {
  if (mimeType.includes("wav")) return "speech.wav";
  if (mimeType.includes("mpeg") || mimeType.includes("mp3")) return "speech.mp3";
  if (mimeType.includes("ogg")) return "speech.ogg";
  if (mimeType.includes("webm")) return "speech.webm";
  if (mimeType.includes("mp4")) return "speech.mp4";
  return "speech.wav";
}

function mimeToSpeechFormat(mimeType: string): string {
  if (mimeType.includes("wav")) return "wav";
  if (mimeType.includes("mpeg") || mimeType.includes("mp3")) return "mp3";
  if (mimeType.includes("ogg") || mimeType.includes("opus")) return "opus";
  if (mimeType.includes("pcm")) return "pcm";
  return "wav";
}

async function readErrorSnippet(response: Response): Promise<string> {
  try {
    const text = (await response.text()).replace(/\s+/g, " ").trim();
    return text.slice(0, 180);
  } catch {
    return "";
  }
}

export class OpenAiCompatibleSpeechToText implements SpeechToTextProvider {
  constructor(
    private readonly config: SpeechProviderConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async transcribe(input: VoiceAudioInput, signal: AbortSignal): Promise<string> {
    const body = new FormData();
    body.set("model", this.config.model);
    body.set("file", new Blob([Buffer.from(input.bytes)], { type: input.mimeType }), mimeToFilename(input.mimeType));
    const response = await this.fetchImpl(speechUrl(this.config.baseUrl, "/audio/transcriptions"), {
      method: "POST",
      headers: { authorization: "Bearer " + this.config.apiKey },
      body,
      signal,
    });
    if (!response.ok) {
      throw new Error("Speech-to-text request failed with HTTP " + response.status + (await readErrorSnippet(response) ? "" : "."));
    }
    const payload: unknown = await response.json();
    if (typeof payload === "string") return payload;
    if (payload && typeof payload === "object" && "text" in payload && typeof payload.text === "string") {
      return payload.text;
    }
    throw new Error("Speech-to-text provider returned an unexpected payload.");
  }
}

export class OpenAiCompatibleTextToSpeech implements TextToSpeechProvider {
  constructor(
    private readonly config: SpeechProviderConfig & { voice: string },
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly responseFormat: "mp3" | "wav" | "opus" | "pcm" = "mp3",
  ) {}

  async synthesize(text: string, signal: AbortSignal): Promise<VoiceAudioOutput> {
    const spoken = text.trim();
    if (!spoken) throw new Error("Text-to-speech input must be non-empty.");
    const response = await this.fetchImpl(speechUrl(this.config.baseUrl, "/audio/speech"), {
      method: "POST",
      headers: {
        authorization: "Bearer " + this.config.apiKey,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: this.config.model,
        voice: this.config.voice,
        input: spoken.slice(0, 4_000),
        response_format: this.responseFormat,
      }),
      signal,
    });
    if (!response.ok) {
      throw new Error("Text-to-speech request failed with HTTP " + response.status + ".");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error("Text-to-speech provider returned empty audio.");
    const mimeType = this.responseFormat === "wav"
      ? "audio/wav"
      : this.responseFormat === "opus"
        ? "audio/ogg"
        : this.responseFormat === "pcm"
          ? "audio/pcm"
          : "audio/mpeg";
    return { bytes, mimeType };
  }
}

export function mimeTypeForSpeechFormat(format: string): string {
  return mimeToSpeechFormat(format) === "wav" ? "audio/wav" : "audio/mpeg";
}
