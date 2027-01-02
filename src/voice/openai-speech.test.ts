import assert from "node:assert/strict";
import test from "node:test";
import { OpenAiCompatibleSpeechToText, OpenAiCompatibleTextToSpeech } from "./openai-speech.js";

test("OpenAI-compatible STT posts WAV audio to /audio/transcriptions", async () => {
  const calls: Array<{ url: string; auth?: string }> = [];
  const stt = new OpenAiCompatibleSpeechToText(
    { baseUrl: "https://speech.example.test/v1", apiKey: "stt-key", model: "whisper-1" },
    async (input, init) => {
      calls.push({ url: String(input), auth: (init?.headers as Record<string, string> | undefined)?.authorization });
      assert.equal(init?.method, "POST");
      assert.equal(init?.body instanceof FormData, true);
      return new Response(JSON.stringify({ text: " สวัสดี Sofia " }), { status: 200 });
    },
  );
  const text = await stt.transcribe({ bytes: new Uint8Array([1, 2, 3, 4]), mimeType: "audio/wav", durationMs: 800 }, new AbortController().signal);
  assert.equal(text, " สวัสดี Sofia ");
  assert.deepEqual(calls, [{ url: "https://speech.example.test/v1/audio/transcriptions", auth: "Bearer stt-key" }]);
});

test("OpenAI-compatible TTS posts JSON to /audio/speech and returns mpeg audio", async () => {
  const tts = new OpenAiCompatibleTextToSpeech(
    { baseUrl: "https://speech.example.test/v1/", apiKey: "tts-key", model: "tts-1", voice: "alloy" },
    async (input, init) => {
      assert.equal(String(input), "https://speech.example.test/v1/audio/speech");
      assert.equal((init?.headers as Record<string, string>)["content-type"], "application/json");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.voice, "alloy");
      assert.equal(body.input, "hello");
      return new Response(Uint8Array.from([9, 8, 7]), { status: 200, headers: { "content-type": "audio/mpeg" } });
    },
  );
  const audio = await tts.synthesize("hello", new AbortController().signal);
  assert.equal(audio.mimeType, "audio/mpeg");
  assert.deepEqual([...audio.bytes], [9, 8, 7]);
});
