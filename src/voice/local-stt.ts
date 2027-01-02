import { mkdir, writeFile, access, rename } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import type { SpeechToTextProvider, VoiceAudioInput } from "./workflow.js";
import { convertAudioForWhisper } from "./ffmpeg-audio.js";

export const LOCAL_STT_MODELS: Record<string, { file: string; url: string }> = {
  "base-q5_1": {
    file: "ggml-base-q5_1.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q5_1.bin",
  },
  "small-q5_1": {
    file: "ggml-small-q5_1.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q5_1.bin",
  },
  "base-q8_0": {
    file: "ggml-base-q8_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base-q8_0.bin",
  },
  "small-q8_0": {
    file: "ggml-small-q8_0.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small-q8_0.bin",
  },
};

export interface LocalSttOptions {
  model?: string;
  language?: string;
  binary?: string;
  modelDir?: string;
  fetchImpl?: typeof fetch;
  runWhisper?: (input: { binary: string; modelPath: string; wavPath: string; language: string }) => Promise<string>;
  convertAudio?: typeof convertAudioForWhisper;
}

export function localSttModelId(raw = process.env.SOFIA_LOCAL_STT_MODEL?.trim() || "base-q5_1"): string {
  const normalized = raw.replace(/^ggml-/, "").replace(/\.bin$/, "");
  if (LOCAL_STT_MODELS[normalized]) return normalized;
  if (normalized === "base") return "base-q5_1";
  if (normalized === "small") return "small-q5_1";
  return "base-q5_1";
}

export function localSttModelDir(): string {
  const configured = process.env.SOFIA_LOCAL_STT_DIR?.trim();
  if (configured) return configured;
  const state = process.env.SOFIA_STATE_DIR?.trim();
  return path.join(state || "/var/lib/sofia", "models");
}

export function localWhisperBinary(): string {
  return process.env.SOFIA_WHISPER_CLI?.trim() || "whisper-cli";
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export async function ensureLocalSttModel(options: LocalSttOptions = {}): Promise<{ modelId: string; modelPath: string }> {
  const modelId = localSttModelId(options.model);
  const spec = LOCAL_STT_MODELS[modelId]!;
  const dir = options.modelDir ?? localSttModelDir();
  const modelPath = path.join(dir, spec.file);
  if (await fileExists(modelPath)) return { modelId, modelPath };
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(spec.url);
  if (!response.ok || !response.body) {
    throw new Error("Local STT model download failed with HTTP " + response.status + ".");
  }
  const tempPath = modelPath + ".part";
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(tempPath));
  await rename(tempPath, modelPath);
  return { modelId, modelPath };
}

function runWhisperCli(input: { binary: string; modelPath: string; wavPath: string; language: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(input.binary, [
      "-m", input.modelPath,
      "-f", input.wavPath,
      "-l", input.language,
      "-nt",
      "-np",
      "-t", process.env.SOFIA_LOCAL_STT_THREADS?.trim() || "2",
    ], { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Local STT timed out"));
    }, 60_000);
    child.stdout.on("data", (chunk) => stdout.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(Buffer.from(chunk)));
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error("Local STT failed"));
        return;
      }
      resolve(Buffer.concat(stdout).toString("utf8").trim());
    });
  });
}

export class LocalWhisperSpeechToText implements SpeechToTextProvider {
  readonly modelId: string;

  constructor(private readonly options: LocalSttOptions = {}) {
    this.modelId = localSttModelId(options.model);
  }

  async transcribe(input: VoiceAudioInput, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const converted = await (this.options.convertAudio ?? convertAudioForWhisper)(input.bytes, input.mimeType);
    const { modelPath } = await ensureLocalSttModel(this.options);
    const wavPath = path.join(tmpdir(), "sofia-stt-" + Date.now() + "-" + Math.random().toString(16).slice(2) + ".wav");
    await writeFile(wavPath, converted.bytes);
    const language = this.options.language ?? process.env.SOFIA_LOCAL_STT_LANGUAGE?.trim() ?? "auto";
    const text = await (this.options.runWhisper ?? runWhisperCli)({
      binary: this.options.binary ?? localWhisperBinary(),
      modelPath,
      wavPath,
      language,
    });
    signal.throwIfAborted();
    return text.replace(/\s+/g, " ").trim();
  }
}
