import assert from "node:assert/strict";
import test from "node:test";
import { HuggingFaceSpeechToText, HuggingFaceTextToSpeech } from "./hf-speech.js";
import { EdgeTextToSpeech } from "./edge-speech.js";
import { createSpeechProviders, FallbackTextToSpeech, resolveDiscordSpeechRuntime } from "./providers.js";

const hf = {
  token: "hf-test-token",
  sttModel: "openai/whisper-large-v3-turbo",
  ttsModel: "facebook/mms-tts-tha",
  language: "th",
};

test("Hugging Face STT posts converted WAV audio to the router transcriptions endpoint", async () => {
  const calls: Array<{ url: string; language?: string; model?: string }> = [];
  const stt = new HuggingFaceSpeechToText(hf, async (input, init) => {
    const body = init?.body as FormData;
    calls.push({
      url: String(input),
      language: String(body.get("language") ?? ""),
      model: String(body.get("model") ?? ""),
    });
    assert.equal((init?.headers as Record<string, string>).authorization, "Bearer hf-test-token");
    return new Response(JSON.stringify({ text: "สวัสดีค่ะ" }), { status: 200 });
  }, async (bytes) => ({ bytes, mimeType: "audio/wav" }));
  const text = await stt.transcribe({ bytes: new Uint8Array([1, 2, 3, 4]), mimeType: "audio/wav", durationMs: 800 }, new AbortController().signal);
  assert.equal(text, "สวัสดีค่ะ");
  assert.deepEqual(calls, [{
    url: "https://router.huggingface.co/v1/audio/transcriptions",
    language: "th",
    model: "openai/whisper-large-v3-turbo",
  }]);
});

test("Hugging Face TTS uses the OpenAI-compatible speech route and falls back to hf-inference", async () => {
  const urls: string[] = [];
  const tts = new HuggingFaceTextToSpeech(hf, async (input) => {
    urls.push(String(input));
    if (String(input).endsWith("/audio/speech")) return new Response("no thai voice", { status: 404 });
    return new Response(Uint8Array.from([0x66, 0x4c, 0x61, 0x43, 1, 2]), { status: 200, headers: { "content-type": "audio/flac" } });
  });
  const audio = await tts.synthesize("สวัสดีค่ะ", new AbortController().signal);
  assert.deepEqual(urls, [
    "https://router.huggingface.co/v1/audio/speech",
    "https://router.huggingface.co/hf-inference/models/facebook/mms-tts-tha",
  ]);
  assert.equal(audio.mimeType, "audio/flac");
});

test("Edge fallback synthesizes with the Thai female voice", async () => {
  const tts = new EdgeTextToSpeech("th-TH-PremwadeeNeural", (options) => {
    assert.equal(options.voice, "th-TH-PremwadeeNeural");
    return {
      async *streamAudio() {
        yield Buffer.from([1, 2, 3]);
      },
    };
  });
  const audio = await tts.synthesize("สวัสดีค่ะ", new AbortController().signal);
  assert.equal(audio.mimeType, "audio/mpeg");
  assert.deepEqual([...audio.bytes], [1, 2, 3]);
});

test("TTS fallback uses Edge when Hugging Face synthesis fails", async () => {
  const logs: string[] = [];
  const tts = new FallbackTextToSpeech(
    { async synthesize() { throw new Error("hf tts unavailable"); } },
    { async synthesize() { return { bytes: new Uint8Array([9, 9]), mimeType: "audio/mpeg" }; } },
    () => logs.push("voice.tts.using edge"),
  );
  const audio = await tts.synthesize("สวัสดีค่ะ", new AbortController().signal);
  assert.deepEqual([...audio.bytes], [9, 9]);
  assert.deepEqual(logs, ["voice.tts.using edge"]);
});

test("speech provider selection prefers Hugging Face when requested or when OpenAI probes fail", async () => {
  const original = {
    SOFIA_SPEECH_PROVIDER: process.env.SOFIA_SPEECH_PROVIDER,
    HF_TOKEN: process.env.HF_TOKEN,
    SOFIA_BASE_URL: process.env.SOFIA_BASE_URL,
    SOFIA_PROVIDER_API_KEY: process.env.SOFIA_PROVIDER_API_KEY,
    SOFIA_MODEL: process.env.SOFIA_MODEL,
  };
  try {
    process.env.HF_TOKEN = "hf-test-token";
    process.env.SOFIA_SPEECH_PROVIDER = "huggingface";
    const forced = await resolveDiscordSpeechRuntime({
      probeOpenAi: false,
      fetchImpl: async () => new Response(JSON.stringify({ text: "ok" }), { status: 200 }),
    });
    assert.equal(forced.sttProvider, "huggingface");
    assert.equal(forced.config.hfSttModel, "openai/whisper-large-v3-turbo");

    process.env.SOFIA_SPEECH_PROVIDER = "auto";
    process.env.SOFIA_BASE_URL = "https://llm.example.test/v1";
    process.env.SOFIA_PROVIDER_API_KEY = "provider-key";
    process.env.SOFIA_MODEL = "demo";
    const auto = await resolveDiscordSpeechRuntime({
      fetchImpl: async (input) => {
        if (String(input).includes("llm.example.test")) return new Response("missing", { status: 404 });
        return new Response(JSON.stringify({ text: "ok" }), { status: 200 });
      },
    });
    assert.equal(auto.sttProvider, "huggingface");

    const selected = createSpeechProviders({
      open: false,
      autoLeave: true,
      silenceMs: 800,
      minUtteranceMs: 400,
      maxUtteranceMs: 20_000,
      spokenWaitMs: 6_000,
      speechProvider: "huggingface",
      hfToken: "hf-test-token",
      hfSttModel: "openai/whisper-large-v3-turbo",
      hfTtsModel: "facebook/mms-tts-tha",
      hfSttLanguage: "th",
      ttsFallback: "edge",
      stt: { baseUrl: "https://router.huggingface.co/v1", apiKey: "hf-test-token", model: "openai/whisper-large-v3-turbo" },
      tts: { baseUrl: "https://router.huggingface.co/v1", apiKey: "hf-test-token", model: "facebook/mms-tts-tha", voice: "th-TH-PremwadeeNeural" },
    });
    assert.equal(selected.ttsProvider, "huggingface");
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
