import { spawn } from "node:child_process";

export interface ConvertedAudio {
  bytes: Uint8Array;
  mimeType: string;
}

function runFfmpeg(args: string[], input: Uint8Array, timeoutMs = 15_000): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    const errors: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("ffmpeg conversion timed out"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => errors.push(Buffer.from(chunk)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error("ffmpeg conversion failed"));
        return;
      }
      resolve(Buffer.concat(chunks));
    });
    child.stdin.end(Buffer.from(input));
  });
}

/** Convert Discord/WAV audio into 16 kHz mono WAV, which Whisper accepts reliably. */
export async function convertAudioForWhisper(bytes: Uint8Array, mimeType: string): Promise<ConvertedAudio> {
  if (mimeType.includes("wav") && bytes.byteLength > 44) {
    try {
      const converted = await runFfmpeg(
        ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"],
        bytes,
      );
      if (converted.byteLength > 44) return { bytes: converted, mimeType: "audio/wav" };
    } catch {
      // Fall through to the original bytes if ffmpeg is unavailable.
    }
  } else {
    try {
      const converted = await runFfmpeg(
        ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "wav", "pipe:1"],
        bytes,
      );
      if (converted.byteLength > 44) return { bytes: converted, mimeType: "audio/wav" };
    } catch {
      // Keep the original container if conversion fails.
    }
  }
  return { bytes, mimeType };
}

/** Convert TTS audio into Ogg Opus at Discord's 48 kHz stereo playback format. */
export async function convertAudioForDiscordPlayback(bytes: Uint8Array, mimeType: string): Promise<ConvertedAudio> {
  if (mimeType.includes("ogg") || mimeType.includes("opus")) return { bytes, mimeType: "audio/ogg" };
  const converted = await runFfmpeg(
    ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ac", "2", "-ar", "48000", "-c:a", "libopus", "-f", "ogg", "pipe:1"],
    bytes,
  );
  if (converted.byteLength < 16) throw new Error("ffmpeg produced empty Discord playback audio.");
  return { bytes: converted, mimeType: "audio/ogg" };
}
