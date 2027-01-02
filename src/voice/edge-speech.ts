import type { TextToSpeechProvider, VoiceAudioOutput } from "./workflow.js";

export const EDGE_THAI_FEMALE_VOICE = "th-TH-PremwadeeNeural";

export interface EdgeTtsLike {
  streamAudio(text: string): AsyncIterable<Buffer | { part?: string }>;
}

export type EdgeTtsFactory = (options: { voice: string; lang: string }) => EdgeTtsLike;

async function defaultFactory(options: { voice: string; lang: string }): Promise<EdgeTtsLike> {
  const imported = await import("node-edge-tts");
  const EdgeTTS = (imported as { EdgeTTS?: new (options: { voice: string; lang: string }) => EdgeTtsLike }).EdgeTTS
    ?? (imported as { default?: { EdgeTTS?: new (options: { voice: string; lang: string }) => EdgeTtsLike } }).default?.EdgeTTS;
  if (!EdgeTTS) throw new Error("node-edge-tts did not export EdgeTTS.");
  return new EdgeTTS(options);
}

export class EdgeTextToSpeech implements TextToSpeechProvider {
  constructor(
    private readonly voice = EDGE_THAI_FEMALE_VOICE,
    private readonly factory?: EdgeTtsFactory,
  ) {}

  async synthesize(text: string, signal: AbortSignal): Promise<VoiceAudioOutput> {
    const spoken = text.trim();
    if (!spoken) throw new Error("Text-to-speech input must be non-empty.");
    signal.throwIfAborted();
    try {
      return await this.synthesizeOnce(spoken, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      console.error("voice.tts.error " + JSON.stringify({
        provider: "edge",
        error: error instanceof Error ? error.message : String(error),
      }));
      return this.synthesizeOnce(spoken, signal);
    }
  }

  private async synthesizeOnce(spoken: string, signal: AbortSignal): Promise<VoiceAudioOutput> {
    const tts = this.factory
      ? this.factory({ voice: this.voice, lang: "th-TH" })
      : await defaultFactory({ voice: this.voice, lang: "th-TH" });
    const chunks: Buffer[] = [];
    for await (const chunk of tts.streamAudio(spoken.slice(0, 4_000))) {
      signal.throwIfAborted();
      if (Buffer.isBuffer(chunk)) chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.byteLength === 0) throw new Error("Edge text-to-speech returned empty audio.");
    return { bytes, mimeType: "audio/mpeg" };
  }
}
