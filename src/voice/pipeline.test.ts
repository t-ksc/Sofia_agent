import assert from "node:assert/strict";
import test from "node:test";
import { DiscordVoicePipeline } from "./pipeline.js";
import { DiscordVoiceSession } from "./session.js";
import { encodePcmWav } from "./audio.js";

function tone(durationMs: number, amplitude = 4_000): Buffer {
  const samples = Math.round(48_000 * 2 * (durationMs / 1_000));
  const pcm = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) pcm.writeInt16LE(amplitude, index * 2);
  return pcm;
}

test("voice pipeline transcribes, asks Sofia, and synthesizes a spoken reply", async () => {
  const calls: string[] = [];
  const pipeline = new DiscordVoicePipeline({
    speechToText: { async transcribe() { calls.push("stt"); return " เปิดไฟล์ให้หน่อย "; } },
    textToSpeech: { async synthesize(text) { calls.push("tts:" + text); return { bytes: new Uint8Array([1]), mimeType: "audio/mpeg" }; } },
    agent: { async reply(transcript) { calls.push("agent:" + transcript); return { spokenText: "ได้ค่ะ", detailText: "เปิดไฟล์แล้วค่ะ" }; } },
  });
  const result = await pipeline.processUtterance({
    bytes: encodePcmWav(tone(500)),
    mimeType: "audio/wav",
    durationMs: 500,
  }, new AbortController().signal);
  assert.deepEqual(calls, ["stt", "agent:เปิดไฟล์ให้หน่อย", "tts:ได้ค่ะ"]);
  assert.equal(result.transcript, "เปิดไฟล์ให้หน่อย");
  assert.equal(result.spokenText, "ได้ค่ะ");
});

test("voice session barge-in stops playback when the speaker talks again", async () => {
  const events: string[] = [];
  let stopCount = 0;
  const pipeline = new DiscordVoicePipeline({
    speechToText: { async transcribe() { return "hello"; } },
    textToSpeech: { async synthesize(text) { events.push("speak:" + text); return { bytes: new Uint8Array([2, 2]), mimeType: "audio/mpeg" }; } },
    agent: { async reply() { return { spokenText: "hi there", detailText: "hi there from Sofia" }; } },
  });
  let releasePlay: (() => void) | undefined;
  const session = new DiscordVoiceSession({
    guildId: "1",
    voiceChannelId: "2",
    textChannelId: "3",
    pipeline,
    silenceMs: 100,
    minUtteranceMs: 80,
    maxUtteranceMs: 5_000,
    spokenWaitMs: 5_000,
    canListenTo: (userId) => userId === "owner",
    io: {
      async play() {
        events.push("play");
        await new Promise<void>((resolve) => { releasePlay = resolve; });
      },
      stopPlayback() {
        stopCount += 1;
        events.push("stop");
        releasePlay?.();
      },
      destroy() { events.push("destroy"); },
    },
    onDetail: async (text) => { events.push("detail:" + text); },
  });

  session.handlePcm("owner", tone(120));
  session.handlePcm("owner", Buffer.alloc(48_000 * 2 * 2 * 0.12));
  for (let attempt = 0; attempt < 40 && !events.includes("play"); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(events.includes("play"), true);
  session.handlePcm("owner", tone(40));
  assert.equal(stopCount, 0);
  session.handlePcm("owner", tone(260));
  assert.equal(stopCount > 0, true);
  session.close();
});

test("voice barge-in cancels playback without throwing", async () => {
  const pipeline = new DiscordVoicePipeline({
    speechToText: { async transcribe() { return "hello"; } },
    textToSpeech: { async synthesize() { return { bytes: new Uint8Array([1]), mimeType: "audio/mpeg" }; } },
    agent: { async reply() { return { spokenText: "ได้ค่ะ", detailText: "ได้ค่ะ" }; } },
  });
  let releasePlay: (() => void) | undefined;
  const session = new DiscordVoiceSession({
    guildId: "1",
    voiceChannelId: "2",
    textChannelId: "3",
    pipeline,
    silenceMs: 80,
    minUtteranceMs: 40,
    maxUtteranceMs: 2_000,
    canListenTo: () => true,
    io: {
      async play() { await new Promise<void>((resolve) => { releasePlay = resolve; }); },
      stopPlayback() { releasePlay?.(); },
      destroy() {},
    },
  });
  const notice = session.playNotice("โซเฟียเข้าห้องเสียงแล้วค่ะ");
  for (let attempt = 0; attempt < 20 && !releasePlay; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.doesNotThrow(() => session.bargeIn());
  await notice;
  session.close();
});

test("voice session ignores speakers who are not allowed", async () => {
  let transcribed = 0;
  const pipeline = new DiscordVoicePipeline({
    speechToText: { async transcribe() { transcribed += 1; return "nope"; } },
    agent: { async reply() { return { spokenText: "x", detailText: "x" }; } },
  });
  const session = new DiscordVoiceSession({
    guildId: "1",
    voiceChannelId: "2",
    textChannelId: "3",
    pipeline,
    silenceMs: 80,
    minUtteranceMs: 40,
    maxUtteranceMs: 2_000,
    canListenTo: (userId) => userId === "owner",
    io: { async play() {}, stopPlayback() {}, destroy() {} },
  });
  session.handlePcm("stranger", tone(120));
  session.handlePcm("stranger", Buffer.alloc(4_000));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(transcribed, 0);
  session.close();
});
