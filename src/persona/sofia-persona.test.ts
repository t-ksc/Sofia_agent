import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSofiaThai, SOFIA_PERSONA_INSTRUCTIONS } from "./sofia-persona.js";

test("Sofia persona is explicitly female and uses feminine Thai particles", () => {
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /female AI assistant/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /ค่ะ and คะ/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /Never use.*ครับ/);
});

test("normalizes masculine Thai sentence endings without changing unrelated text", () => {
  assert.equal(normalizeSofiaThai("สวัสดีครับ"), "สวัสดีค่ะ");
  assert.equal(normalizeSofiaThai("เข้าใจไหมครับ"), "เข้าใจไหมคะ");
  assert.equal(normalizeSofiaThai("ได้เลยนะครับ"), "ได้เลยนะคะ");
  assert.equal(normalizeSofiaThai("ขอบคุณครับผม"), "ขอบคุณค่ะ");
  assert.equal(normalizeSofiaThai("Sofia Agent v1"), "Sofia Agent v1");
  assert.equal(normalizeSofiaThai("ครับผมอยู่ในข้อความ"), "ครับผมอยู่ในข้อความ");
});
