import { Readable } from "node:stream";
import {
  DISCORD_PCM_FORMAT,
  SilenceUtteranceDetector,
  encodePcmWav,
  pcmRms,
  type CompletedUtterance,
} from "./audio.js";
import type { DiscordVoicePipeline } from "./pipeline.js";
import type { loadDiscordVoiceLibraries } from "./load.js";
import { looksLikeThai, voiceProgressNotice } from "./spoken.js";

export interface VoicePlaybackHandle {
  stop(): void;
}

export interface DiscordVoiceSessionIo {
  play(audio: Uint8Array, mimeType: string, signal: AbortSignal): Promise<void>;
  stopPlayback(): void;
  destroy(): void;
}

export interface DiscordVoiceSessionOptions {
  guildId: string;
  voiceChannelId: string;
  textChannelId: string;
  pipeline: DiscordVoicePipeline;
  io: DiscordVoiceSessionIo;
  silenceMs: number;
  minUtteranceMs: number;
  maxUtteranceMs: number;
  spokenWaitMs?: number;
  canListenTo(userId: string): boolean;
  onDetail?(text: string): Promise<void>;
  onError?(error: unknown): void;
  decodeOpus?: (packet: Uint8Array) => Uint8Array;
}

interface UserListenState {
  detector: SilenceUtteranceDetector;
  busy: boolean;
}

/**
 * Per-guild Discord voice session: listen, detect end of utterance, think, speak,
 * and barge-in when a listener starts talking over playback.
 */
export class DiscordVoiceSession {
  private readonly users = new Map<string, UserListenState>();
  private speaking = false;
  private closed = false;
  private turn: AbortController | undefined;
  private lastLanguageThai = true;

  constructor(private readonly options: DiscordVoiceSessionOptions) {}

  get guildId(): string {
    return this.options.guildId;
  }

  get voiceChannelId(): string {
    return this.options.voiceChannelId;
  }

  get textChannelId(): string {
    return this.options.textChannelId;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  async playNotice(text: string): Promise<void> {
    await this.speakText(text, new AbortController().signal);
  }

  handlePcm(userId: string, pcm: Uint8Array): void {
    if (this.closed || !this.options.canListenTo(userId) || pcm.byteLength === 0) return;
    if (this.speaking && pcmRms(pcm) >= 500) this.bargeIn();
    const state = this.userState(userId);
    const utterance = state.detector.push(pcm);
    if (utterance) void this.handleUtterance(userId, utterance);
  }

  handleOpus(userId: string, packet: Uint8Array): void {
    if (!this.options.decodeOpus) return;
    try {
      this.handlePcm(userId, this.options.decodeOpus(packet));
    } catch (error) {
      this.options.onError?.(error);
    }
  }

  async handleTextTurn(userId: string, text: string): Promise<string> {
    if (!this.options.canListenTo(userId)) return "";
    this.bargeIn();
    const controller = new AbortController();
    this.turn = controller;
    try {
      const thought = await this.thinkWithProgress(text, controller.signal);
      this.lastLanguageThai = looksLikeThai(text) || looksLikeThai(thought.spokenText);
      await this.speakText(thought.spokenText, controller.signal);
      return thought.detailText;
    } finally {
      if (this.turn === controller) this.turn = undefined;
    }
  }

  bargeIn(): void {
    this.turn?.abort(new Error("Voice barge-in"));
    this.options.io.stopPlayback();
    this.speaking = false;
  }

  close(): void {
    this.closed = true;
    this.bargeIn();
    this.users.clear();
    this.options.io.destroy();
  }

  private userState(userId: string): UserListenState {
    const existing = this.users.get(userId);
    if (existing) return existing;
    const created: UserListenState = {
      detector: new SilenceUtteranceDetector({
        silenceMs: this.options.silenceMs,
        minUtteranceMs: this.options.minUtteranceMs,
        maxUtteranceMs: this.options.maxUtteranceMs,
      }),
      busy: false,
    };
    this.users.set(userId, created);
    return created;
  }

  private async handleUtterance(userId: string, utterance: CompletedUtterance): Promise<void> {
    const state = this.userState(userId);
    if (state.busy) return;
    state.busy = true;
    this.bargeIn();
    const controller = new AbortController();
    this.turn = controller;
    try {
      const wav = encodePcmWav(utterance.pcm, DISCORD_PCM_FORMAT);
      const transcript = await this.options.pipeline.transcribe({
        bytes: wav,
        mimeType: "audio/wav",
        durationMs: utterance.durationMs,
      }, controller.signal);
      const thought = await this.thinkWithProgress(transcript, controller.signal);
      this.lastLanguageThai = looksLikeThai(transcript) || looksLikeThai(thought.spokenText);
      if (thought.detailText) await this.options.onDetail?.(thought.detailText);
      await this.speakText(thought.spokenText, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) this.options.onError?.(error);
    } finally {
      state.busy = false;
      if (this.turn === controller) this.turn = undefined;
    }
  }

  private async thinkWithProgress(transcript: string, signal: AbortSignal): Promise<{ spokenText: string; detailText: string }> {
    const waitMs = this.options.spokenWaitMs ?? 6_000;
    let finished = false;
    const pending = this.options.pipeline.think(transcript, signal).finally(() => { finished = true; });
    const timer = setTimeout(() => {
      if (!finished && !signal.aborted) {
        void this.speakText(voiceProgressNotice(this.lastLanguageThai), signal).catch(() => undefined);
      }
    }, waitMs);
    try {
      return await pending;
    } finally {
      clearTimeout(timer);
    }
  }

  private async speakText(text: string, signal: AbortSignal): Promise<void> {
    const audio = await this.options.pipeline.speak(text, signal);
    if (!audio) return;
    await this.playAudio(audio.bytes, audio.mimeType, signal);
  }

  private async playAudio(bytes: Uint8Array, mimeType: string, signal: AbortSignal): Promise<void> {
    if (this.closed || signal.aborted) return;
    this.speaking = true;
    try {
      await this.options.io.play(bytes, mimeType, signal);
    } finally {
      this.speaking = false;
    }
  }
}

export function createOpusDecoder(OpusScript: typeof import("opusscript")): (packet: Uint8Array) => Uint8Array {
  const decoder = new OpusScript(48_000, 2, OpusScript.Application.VOIP);
  return (packet) => decoder.decode(Buffer.from(packet));
}

export async function createDiscordVoiceConnectionIo(
  libraries: Awaited<ReturnType<typeof loadDiscordVoiceLibraries>>,
  connection: import("@discordjs/voice").VoiceConnection,
): Promise<DiscordVoiceSessionIo & { subscribe(userId: string, onOpus: (packet: Uint8Array) => void): void }> {
  const player = libraries.voice.createAudioPlayer({
    behaviors: { noSubscriber: libraries.voice.NoSubscriberBehavior.Play },
  });
  connection.subscribe(player);
  let currentAbort: (() => void) | undefined;

  return {
    subscribe(userId, onOpus) {
      const stream = connection.receiver.subscribe(userId, {
        end: { behavior: libraries.voice.EndBehaviorType.Manual },
      });
      stream.on("data", (packet: Buffer) => onOpus(packet));
      stream.on("error", () => undefined);
    },
    async play(audio, mimeType, signal) {
      const resource = libraries.voice.createAudioResource(Readable.from(Buffer.from(audio)), {
        inputType: mimeType.includes("ogg") || mimeType.includes("opus")
          ? libraries.voice.StreamType.OggOpus
          : libraries.voice.StreamType.Arbitrary,
      });
      player.play(resource);
      await new Promise<void>((resolve, reject) => {
        const onIdle = () => {
          cleanup();
          resolve();
        };
        const onAbort = () => {
          player.stop(true);
          cleanup();
          resolve();
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const cleanup = () => {
          player.off("stateChange", onState);
          signal.removeEventListener("abort", onAbort);
          currentAbort = undefined;
        };
        const onState = (_oldState: unknown, newState: { status: string }) => {
          if (newState.status === libraries.voice.AudioPlayerStatus.Idle) onIdle();
        };
        currentAbort = onAbort;
        player.on("stateChange", onState);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        player.on("error", onError);
      });
    },
    stopPlayback() {
      currentAbort?.();
      player.stop(true);
    },
    destroy() {
      player.stop(true);
      connection.destroy();
    },
  };
}
