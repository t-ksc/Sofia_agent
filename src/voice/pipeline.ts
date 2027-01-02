import type { SpeechToTextProvider, TextToSpeechProvider, VoiceAudioInput, VoiceAudioOutput } from "./workflow.js";
import { normalizeSofiaSpokenThai, toSpokenReply } from "./spoken.js";

export interface VoiceTurnAgent {
  reply(transcript: string, signal: AbortSignal): Promise<{ spokenText: string; detailText: string; longRunning?: boolean }>;
}

export interface DiscordVoiceTurnResult {
  transcript: string;
  spokenText: string;
  detailText: string;
  audioReply?: VoiceAudioOutput;
  longRunning?: boolean;
}

export interface DiscordVoicePipelineOptions {
  speechToText: SpeechToTextProvider;
  textToSpeech?: TextToSpeechProvider;
  agent: VoiceTurnAgent;
}

/**
 * Discord voice turn pipeline with mocked-friendly STT/TTS/agent boundaries.
 * Audio stays in memory; providers are injected by the host.
 */
export class DiscordVoicePipeline {
  constructor(private readonly options: DiscordVoicePipelineOptions) {}

  async transcribe(input: VoiceAudioInput, signal: AbortSignal): Promise<string> {
    const transcript = (await this.options.speechToText.transcribe(input, signal)).trim();
    if (!transcript) throw new Error("Speech-to-text provider returned an empty transcript");
    return transcript;
  }

  async think(transcript: string, signal: AbortSignal): Promise<{ spokenText: string; detailText: string; longRunning?: boolean }> {
    const reply = await this.options.agent.reply(transcript, signal);
    const spokenText = toSpokenReply(reply.spokenText || reply.detailText);
    if (!spokenText) throw new Error("Sofia agent returned an empty voice reply");
    return {
      spokenText,
      detailText: normalizeSofiaSpokenThai(reply.detailText.trim() || spokenText),
      ...(reply.longRunning ? { longRunning: true } : {}),
    };
  }

  async speak(text: string, signal: AbortSignal): Promise<VoiceAudioOutput | undefined> {
    if (!this.options.textToSpeech) return undefined;
    return this.options.textToSpeech.synthesize(text, signal);
  }

  async processUtterance(input: VoiceAudioInput, signal: AbortSignal): Promise<DiscordVoiceTurnResult> {
    const transcript = await this.transcribe(input, signal);
    const thought = await this.think(transcript, signal);
    const audioReply = await this.speak(thought.spokenText, signal);
    return {
      transcript,
      spokenText: thought.spokenText,
      detailText: thought.detailText,
      ...(audioReply ? { audioReply } : {}),
      ...(thought.longRunning ? { longRunning: true } : {}),
    };
  }
}
