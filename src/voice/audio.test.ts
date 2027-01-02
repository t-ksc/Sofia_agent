import assert from "node:assert/strict";
import test from "node:test";
import { SilenceUtteranceDetector, encodePcmWav, pcmDurationMs, pcmRms } from "./audio.js";
import { convertAudioForDiscordPlayback } from "./ffmpeg-audio.js";

function tone(durationMs: number, amplitude = 4_000): Buffer {
  const samples = Math.round(48_000 * 2 * (durationMs / 1_000));
  const pcm = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    pcm.writeInt16LE(amplitude, index * 2);
  }
  return pcm;
}

function silence(durationMs: number): Buffer {
  return tone(durationMs, 0);
}

test("PCM helpers measure duration, energy, and WAV headers", () => {
  const pcm = tone(100);
  assert.equal(pcmDurationMs(pcm), 100);
  assert.equal(pcmRms(silence(40)) < 10, true);
  assert.equal(pcmRms(pcm) > 1_000, true);
  const wav = encodePcmWav(pcm);
  assert.equal(Buffer.from(wav.subarray(0, 4)).toString("ascii"), "RIFF");
  assert.equal(Buffer.from(wav.subarray(8, 12)).toString("ascii"), "WAVE");
  assert.equal(wav.byteLength, 44 + pcm.byteLength);
});

test("silence detector ends an utterance after trailing silence", () => {
  const detector = new SilenceUtteranceDetector({ silenceMs: 200, minUtteranceMs: 100, maxUtteranceMs: 5_000 });
  assert.equal(detector.push(tone(150)), undefined);
  const utterance = detector.push(silence(220));
  assert.ok(utterance);
  assert.equal(utterance!.durationMs >= 300, true);
  assert.equal(detector.isSpeaking, false);
});

test("silence detector ignores tiny blips and flushes a long utterance", () => {
  const detector = new SilenceUtteranceDetector({ silenceMs: 200, minUtteranceMs: 300, maxUtteranceMs: 500 });
  assert.equal(detector.push(tone(80)), undefined);
  assert.equal(detector.push(silence(220)), undefined);
  const long = detector.push(tone(520));
  assert.ok(long);
});

test("ffmpeg converts WAV speech into Ogg Opus for Discord playback", async () => {
  const wav = encodePcmWav(tone(200));
  const converted = await convertAudioForDiscordPlayback(wav, "audio/wav");
  assert.equal(converted.mimeType, "audio/ogg");
  assert.ok(converted.bytes.byteLength > 16);
});
