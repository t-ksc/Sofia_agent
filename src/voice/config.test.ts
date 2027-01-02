import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { defaultFemaleTtsVoice, loadDiscordVoiceRuntimeConfig } from "./config.js";

const names = [
  "SOFIA_BASE_URL",
  "SOFIA_PROVIDER_API_KEY",
  "SOFIA_MODEL",
  "SOFIA_STT_BASE_URL",
  "SOFIA_STT_API_KEY",
  "SOFIA_STT_MODEL",
  "SOFIA_TTS_BASE_URL",
  "SOFIA_TTS_API_KEY",
  "SOFIA_TTS_MODEL",
  "SOFIA_TTS_VOICE",
  "SOFIA_MODEL_PROVIDER",
  "OPENROUTER_API_KEY",
  "GEMINI_API_KEY",
  "ANTHROPIC_API_KEY",
  "SOFIA_SPEECH_PROVIDER",
  "HF_TOKEN",
  "SOFIA_HF_STT_MODEL",
  "SOFIA_TTS_FALLBACK",
];
const original = Object.fromEntries(names.map((name) => [name, process.env[name]]));

afterEach(() => {
  for (const name of names) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
});

test("defaults TTS to a female voice for the configured provider", () => {
  assert.equal(defaultFemaleTtsVoice("https://api.openai.com/v1", "tts-1"), "nova");
  assert.equal(defaultFemaleTtsVoice("https://eastus.tts.speech.microsoft.com", "neural"), "th-TH-PremwadeeNeural");
  assert.equal(defaultFemaleTtsVoice("https://texttospeech.googleapis.com/v1", "th-TH"), "th-TH-Standard-A");
  process.env.SOFIA_BASE_URL = "https://llm.example.test/v1";
  process.env.SOFIA_PROVIDER_API_KEY = "provider-key";
  process.env.SOFIA_MODEL = "demo-model";
  delete process.env.SOFIA_TTS_VOICE;
  const config = loadDiscordVoiceRuntimeConfig();
  assert.equal(config.tts.voice, "nova");
  process.env.SOFIA_TTS_VOICE = "shimmer";
  assert.equal(loadDiscordVoiceRuntimeConfig().tts.voice, "shimmer");
});

test("loads Hugging Face speech settings from HF_TOKEN", () => {
  process.env.SOFIA_SPEECH_PROVIDER = "huggingface";
  process.env.HF_TOKEN = "hf-test-token";
  const config = loadDiscordVoiceRuntimeConfig();
  assert.equal(config.speechProvider, "huggingface");
  assert.equal(config.hfSttModel, "openai/whisper-large-v3-turbo");
  assert.equal(config.ttsFallback, "edge");
  assert.equal(config.tts.voice, "th-TH-PremwadeeNeural");
});
