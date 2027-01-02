import assert from "node:assert/strict";
import test from "node:test";
import { logSpeechProbe, probeSpeechToText, probeTextToSpeech } from "./probe.js";

test("STT and TTS probes report availability from cheap HTTP checks", async () => {
  const stt = await probeSpeechToText(
    { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "whisper-1" },
    async (input, init) => {
      assert.equal(String(input), "https://speech.example.test/v1/audio/transcriptions");
      assert.equal(init?.method, "POST");
      assert.equal(init?.body instanceof FormData, true);
      return new Response("missing file", { status: 400 });
    },
  );
  assert.deepEqual(stt, { available: true, status: 400 });

  const tts = await probeTextToSpeech(
    { baseUrl: "https://speech.example.test/v1", apiKey: "k", model: "tts-1", voice: "nova" },
    async (input, init) => {
      assert.equal(String(input), "https://speech.example.test/v1/audio/speech");
      assert.equal(JSON.parse(String(init?.body)).input, "");
      return new Response("Model not supported by provider hf-inference", { status: 400 });
    },
  );
  assert.deepEqual(tts, { available: false, status: 400 });

  const logs: string[] = [];
  logSpeechProbe("stt", stt, (message) => logs.push(message));
  logSpeechProbe("tts", tts, (message) => logs.push(message));
  assert.deepEqual(logs, ["voice.stt.available true 400", "voice.tts.available false 400"]);
  logSpeechProbe("stt", { available: true, status: 401, provider: "huggingface" }, (message) => logs.push(message));
  assert.equal(logs.at(-1), "voice.stt.available true 401 provider=huggingface");
});
