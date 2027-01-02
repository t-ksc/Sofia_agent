import assert from "node:assert/strict";
import test from "node:test";
import { normalizeSofiaSpokenThai, toSpokenReply, voiceJoinNotice, VOICE_SPOKEN_STYLE_CONTEXT } from "./spoken.js";

test("spoken style uses Sofia's female persona and Thai self-reference", () => {
  assert.match(VOICE_SPOKEN_STYLE_CONTEXT, /female/i);
  assert.match(VOICE_SPOKEN_STYLE_CONTEXT, /ค่ะ/);
  assert.match(VOICE_SPOKEN_STYLE_CONTEXT, /โซเฟีย/);
  assert.equal(voiceJoinNotice(true).includes("ค่ะ"), true);
  assert.equal(voiceJoinNotice(true).includes("โซเฟีย"), true);
  assert.equal(normalizeSofiaSpokenThai("ได้ครับ ผมทำให้แล้ว"), "ได้ค่ะ โซเฟียทำให้แล้ว");
  assert.equal(normalizeSofiaSpokenThai("เข้าใจไหมครับ"), "เข้าใจไหมคะ");
  assert.equal(toSpokenReply("สวัสดีครับ ผมช่วยได้"), "สวัสดีค่ะ โซเฟียช่วยได้");
  assert.equal(normalizeSofiaSpokenThai('ผู้ใช้พูดว่า "ขอบคุณครับ"'), 'ผู้ใช้พูดว่า "ขอบคุณครับ"');
});
