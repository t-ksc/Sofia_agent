import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { LocalWhisperSpeechToText, ensureLocalSttModel, localSttModelId } from "./local-stt.js";
import { resolveDiscordSpeechRuntime } from "./providers.js";
import { clearHuggingFaceTtsFailure } from "./tts-cache.js";

test("local STT model ids normalize to quantized whisper.cpp files", () => {
  assert.equal(localSttModelId("base"), "base-q5_1");
  assert.equal(localSttModelId("small-q5_1"), "small-q5_1");
  assert.equal(localSttModelId("ggml-base-q5_1.bin"), "base-q5_1");
});

test("local STT adapter converts audio and runs a mocked whisper binary", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "sofia-stt-"));
  await writeFile(path.join(dir, "ggml-base-q5_1.bin"), "model");
  const calls: string[] = [];
  const stt = new LocalWhisperSpeechToText({
    model: "base-q5_1",
    modelDir: dir,
    language: "th",
    convertAudio: async (bytes) => ({ bytes, mimeType: "audio/wav" }),
    runWhisper: async (input) => {
      calls.push(input.language + ":" + path.basename(input.modelPath));
      return " สวัสดีค่ะ ";
    },
  });
  const text = await stt.transcribe({ bytes: new Uint8Array([1, 2, 3, 4]), mimeType: "audio/wav", durationMs: 500 }, new AbortController().signal);
  assert.equal(text, "สวัสดีค่ะ");
  assert.deepEqual(calls, ["th:ggml-base-q5_1.bin"]);
  const ensured = await ensureLocalSttModel({ model: "base-q5_1", modelDir: dir });
  assert.equal(ensured.modelPath.endsWith("ggml-base-q5_1.bin"), true);
});

test("Hugging Face STT 402 falls back to local STT and TTS 400 falls back to Edge", async () => {
  const original = {
    SOFIA_SPEECH_PROVIDER: process.env.SOFIA_SPEECH_PROVIDER,
    HF_TOKEN: process.env.HF_TOKEN,
    SOFIA_TTS_FALLBACK: process.env.SOFIA_TTS_FALLBACK,
  };
  clearHuggingFaceTtsFailure();
  try {
    process.env.SOFIA_SPEECH_PROVIDER = "huggingface";
    process.env.HF_TOKEN = "hf-test-token";
    process.env.SOFIA_TTS_FALLBACK = "edge";
    const runtime = await resolveDiscordSpeechRuntime({
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.includes("/audio/transcriptions")) {
          return new Response("Add a card and verify it with 3D Secure", { status: 402 });
        }
        return new Response("Model not supported by provider hf-inference", { status: 400 });
      },
    });
    assert.equal(runtime.sttProvider, "local");
    assert.equal(runtime.ttsProvider, "edge");
  } finally {
    clearHuggingFaceTtsFailure();
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
