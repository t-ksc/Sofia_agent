import test from "node:test";
import assert from "node:assert/strict";
import { normalizeSofiaThai, SOFIA_PERSONA_INSTRUCTIONS } from "./sofia-persona.js";

test("Sofia's identity and language policy are universal", () => {
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /female AI assistant/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /language the user is currently using/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /do not restrict responses to a fixed language list/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /switch naturally/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /Do not force gendered particles/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /For Thai responses/);
});

test("Thai-only presentation helper normalizes common feminine endings", () => {
  assert.equal(normalizeSofiaThai("สวัสดีครับ"), "สวัสดีค่ะ");
  assert.equal(normalizeSofiaThai("เข้าใจไหมครับ"), "เข้าใจไหมคะ");
  assert.equal(normalizeSofiaThai("ได้เลยนะครับ"), "ได้เลยนะคะ");
  assert.equal(normalizeSofiaThai("ขอบคุณครับผม"), "ขอบคุณค่ะ");
  assert.equal(normalizeSofiaThai("รับทราบครับ,"), "รับทราบค่ะ,");
  assert.equal(normalizeSofiaThai("Hello, how can I help you?"), "Hello, how can I help you?");
  assert.equal(normalizeSofiaThai("Hola, ¿cómo puedo ayudarte?"), "Hola, ¿cómo puedo ayudarte?");
  assert.equal(normalizeSofiaThai("Bonjour, comment puis-je vous aider ?"), "Bonjour, comment puis-je vous aider ?");
});

test("does not rewrite quoted text, code, Markdown blockquotes, or JSON", () => {
  assert.equal(normalizeSofiaThai('ผู้ใช้พูดว่า "ขอบคุณครับ"'), 'ผู้ใช้พูดว่า "ขอบคุณครับ"');
  assert.equal(normalizeSofiaThai("ข้อความอ้างอิง: “สวัสดีครับ”"), "ข้อความอ้างอิง: “สวัสดีครับ”");
  assert.equal(normalizeSofiaThai("ตัวอย่าง: `สวัสดีครับ`"), "ตัวอย่าง: `สวัสดีครับ`");
  assert.equal(normalizeSofiaThai("> ผู้ใช้: สวัสดีครับ\nตอบกลับครับ"), "> ผู้ใช้: สวัสดีครับ\nตอบกลับค่ะ");
  assert.equal(normalizeSofiaThai('{"message":"สวัสดีครับ"}'), '{"message":"สวัสดีครับ"}');
  assert.equal(normalizeSofiaThai("```ts\nconst message = \"ครับ\";\n```"), "```ts\nconst message = \"ครับ\";\n```");
});
