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
import { convertAudioForDiscordPlayback } from "./ffmpeg-audio.js";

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
  private bargeLoudMs = 0;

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
    console.log("voice.greeting.start " + JSON.stringify({ chars: text.length }));
    try {
      await this.speakText(text, new AbortController().signal);
      console.log("voice.greeting.ok");
    } catch (error) {
      console.error("voice.greeting.error " + JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }));
      throw error;
    }
  }

  handlePcm(userId: string, pcm: Uint8Array): void {
    if (this.closed || !this.options.canListenTo(userId) || pcm.byteLength === 0) return;
    if (this.speaking) this.maybeBargeIn(pcm);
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
    if (this.speaking) this.bargeIn();
    const controller = new AbortController();
    this.turn = controller;
    try {
      const thought = await this.thinkWithProgress(text, controller.signal);
      this.lastLanguageThai = looksLikeThai(text) || looksLikeThai(thought.spokenText);
      await this.speakText(thought.spokenText, controller.signal);
      return thought.detailText;
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        console.log("voice.bargein " + JSON.stringify({ reason: "cancelled" }));
        return "";
      }
      throw error;
    } finally {
      if (this.turn === controller) this.turn = undefined;
    }
  }

  bargeIn(): void {
    if (!this.speaking && !this.turn) return;
    console.log("voice.bargein " + JSON.stringify({ speaking: this.speaking }));
    this.turn?.abort();
    this.options.io.stopPlayback();
    this.speaking = false;
    this.bargeLoudMs = 0;
  }

  private maybeBargeIn(pcm: Uint8Array): void {
    const frameMs = Math.round((pcm.byteLength / (48_000 * 2 * 2)) * 1_000);
    if (pcmRms(pcm) < 900) {
      this.bargeLoudMs = 0;
      return;
    }
    this.bargeLoudMs += Math.max(frameMs, 20);
    if (this.bargeLoudMs >= 240) this.bargeIn();
  }

  close(): void {
    this.closed = true;
    this.turn?.abort();
    this.options.io.stopPlayback();
    this.speaking = false;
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
    if (this.speaking) this.bargeIn();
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
      if (controller.signal.aborted || isAbortError(error)) {
        console.log("voice.bargein " + JSON.stringify({ reason: "cancelled" }));
      } else {
        this.options.onError?.(error);
      }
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
    const spoken = text.trim();
    if (!spoken || signal.aborted) return;
    console.log("voice.tts.start " + JSON.stringify({ chars: spoken.length }));
    try {
      const audio = await this.options.pipeline.speak(spoken, signal);
      if (!audio || audio.bytes.byteLength === 0) {
        throw new Error("Text-to-speech returned no audio.");
      }
      console.log("voice.tts.ok " + JSON.stringify({ bytes: audio.bytes.byteLength, mimeType: audio.mimeType }));
      await this.playAudio(audio.bytes, audio.mimeType, signal);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) {
        console.log("voice.bargein " + JSON.stringify({ reason: "tts_cancelled" }));
        return;
      }
      console.error("voice.tts.error " + JSON.stringify({
        error: error instanceof Error ? error.message : String(error),
      }));
      throw error;
    }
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || /abort/i.test(error.message));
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
      if (connection.state.status !== libraries.voice.VoiceConnectionStatus.Ready) {
        await libraries.voice.entersState(connection, libraries.voice.VoiceConnectionStatus.Ready, 10_000);
      }
      let playback = { bytes: audio, mimeType };
      try {
        playback = await convertAudioForDiscordPlayback(audio, mimeType);
      } catch (error) {
        console.error("voice.play.transcode_failed " + JSON.stringify({
          error: error instanceof Error ? error.message : String(error),
        }));
      }
      const resource = libraries.voice.createAudioResource(Readable.from(Buffer.from(playback.bytes)), {
        inputType: playback.mimeType.includes("ogg") || playback.mimeType.includes("opus")
          ? libraries.voice.StreamType.OggOpus
          : libraries.voice.StreamType.Arbitrary,
      });
      const subscription = connection.subscribe(player);
      if (!subscription) throw new Error("Discord voice player could not subscribe to the connection.");
      console.log("voice.play.start " + JSON.stringify({
        bytes: playback.bytes.byteLength,
        mimeType: playback.mimeType,
        connection: connection.state.status,
      }));
      await new Promise<void>((resolve, reject) => {
        const onIdle = () => {
          cleanup();
          console.log("voice.play.idle");
          resolve();
        };
        const onAbort = () => {
          player.stop(true);
          cleanup();
          console.log("voice.play.idle");
          resolve();
        };
        const onError = (error: Error) => {
          cleanup();
          console.error("voice.play.error " + JSON.stringify({ error: error.message }));
          reject(error);
        };
        const cleanup = () => {
          player.off("stateChange", onState);
          player.off("error", onError);
          signal.removeEventListener("abort", onAbort);
          currentAbort = undefined;
        };
        const onState = (_oldState: unknown, newState: { status: string }) => {
          if (newState.status === libraries.voice.AudioPlayerStatus.Idle) onIdle();
        };
        currentAbort = onAbort;
        player.on("stateChange", onState);
        player.on("error", onError);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        else player.play(resource);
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
