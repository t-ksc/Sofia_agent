const SAMPLE_RATE = 48_000;
const CHANNELS = 2;
const BYTES_PER_SAMPLE = 2;

export const DISCORD_PCM_FORMAT = {
  sampleRate: SAMPLE_RATE,
  channels: CHANNELS,
  bytesPerSample: BYTES_PER_SAMPLE,
} as const;

export function pcmDurationMs(pcm: Uint8Array, format = DISCORD_PCM_FORMAT): number {
  const frameBytes = format.channels * format.bytesPerSample;
  if (frameBytes <= 0) return 0;
  return Math.round((pcm.byteLength / frameBytes / format.sampleRate) * 1_000);
}

export function pcmRms(pcm: Uint8Array): number {
  if (pcm.byteLength < 2) return 0;
  const samples = Math.floor(pcm.byteLength / 2);
  let sum = 0;
  for (let index = 0; index < samples; index += 1) {
    const sample = pcm[index * 2]! | (pcm[index * 2 + 1]! << 8);
    const signed = sample > 0x7fff ? sample - 0x10000 : sample;
    sum += signed * signed;
  }
  return Math.sqrt(sum / samples);
}

export function encodePcmWav(pcm: Uint8Array, format = DISCORD_PCM_FORMAT): Uint8Array {
  const header = Buffer.alloc(44);
  const dataSize = pcm.byteLength;
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(format.channels, 22);
  header.writeUInt32LE(format.sampleRate, 24);
  header.writeUInt32LE(format.sampleRate * format.channels * format.bytesPerSample, 28);
  header.writeUInt16LE(format.channels * format.bytesPerSample, 32);
  header.writeUInt16LE(format.bytesPerSample * 8, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, Buffer.from(pcm)]);
}

export interface SilenceDetectorOptions {
  silenceMs?: number;
  minUtteranceMs?: number;
  maxUtteranceMs?: number;
  rmsThreshold?: number;
  format?: typeof DISCORD_PCM_FORMAT;
}

export interface CompletedUtterance {
  pcm: Uint8Array;
  durationMs: number;
}

/**
 * Accumulates 48 kHz PCM and emits an utterance after trailing silence.
 * Used both for Discord receive streams and unit tests with synthetic PCM.
 */
export class SilenceUtteranceDetector {
  private readonly silenceMs: number;
  private readonly minUtteranceMs: number;
  private readonly maxUtteranceMs: number;
  private readonly rmsThreshold: number;
  private readonly format: typeof DISCORD_PCM_FORMAT;
  private chunks: Buffer[] = [];
  private voicedMs = 0;
  private trailingSilenceMs = 0;
  private speaking = false;

  constructor(options: SilenceDetectorOptions = {}) {
    this.silenceMs = options.silenceMs ?? 800;
    this.minUtteranceMs = options.minUtteranceMs ?? 400;
    this.maxUtteranceMs = options.maxUtteranceMs ?? 20_000;
    this.rmsThreshold = options.rmsThreshold ?? 500;
    this.format = options.format ?? DISCORD_PCM_FORMAT;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  reset(): void {
    this.chunks = [];
    this.voicedMs = 0;
    this.trailingSilenceMs = 0;
    this.speaking = false;
  }

  push(pcm: Uint8Array): CompletedUtterance | undefined {
    if (pcm.byteLength === 0) return undefined;
    const durationMs = pcmDurationMs(pcm, this.format);
    const voiced = pcmRms(pcm) >= this.rmsThreshold;
    if (voiced) {
      this.speaking = true;
      this.trailingSilenceMs = 0;
      this.voicedMs += durationMs;
      this.chunks.push(Buffer.from(pcm));
    } else if (this.speaking) {
      this.trailingSilenceMs += durationMs;
      this.chunks.push(Buffer.from(pcm));
    }
    const totalMs = this.voicedMs + this.trailingSilenceMs;
    if (this.speaking && (this.trailingSilenceMs >= this.silenceMs || totalMs >= this.maxUtteranceMs)) {
      return this.finish();
    }
    return undefined;
  }

  flush(): CompletedUtterance | undefined {
    if (!this.speaking) return undefined;
    return this.finish();
  }

  private finish(): CompletedUtterance | undefined {
    const pcm = Buffer.concat(this.chunks);
    const durationMs = pcmDurationMs(pcm, this.format);
    const voicedMs = this.voicedMs;
    this.reset();
    if (voicedMs < this.minUtteranceMs || durationMs <= 0) return undefined;
    return { pcm, durationMs };
  }
}

export function concatPcm(chunks: readonly Uint8Array[]): Uint8Array {
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}
