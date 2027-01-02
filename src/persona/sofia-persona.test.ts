import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeSofiaThai,
  presentSofiaReply,
  sofiaPersonaConfig,
  sofiaPersonaInstructions,
  SOFIA_PERSONA_INSTRUCTIONS,
} from "./sofia-persona.js";
import { userFacingThaiTemplates } from "./i18n.js";

test("Sofia's identity and language policy are universal", () => {
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /young woman/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /Always present as a woman/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /language the user is currently using/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /do not restrict responses to a fixed language list/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /switch naturally/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /Do not force gendered particles/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /ค่ะ for statements and คะ for questions/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /โซเฟีย/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /ดิฉัน/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /Never use ผม, ครับ, or ครับผม/);
  assert.match(SOFIA_PERSONA_INSTRUCTIONS, /she\/her/);
});

test("persona gender and self-pronoun are configurable", () => {
  const defaults = sofiaPersonaConfig({});
  assert.equal(defaults.gender, "female");
  assert.equal(defaults.selfPronoun, "โซเฟีย");
  const custom = sofiaPersonaConfig({ SOFIA_PERSONA_GENDER: "female", SOFIA_SELF_PRONOUN: "ดิฉัน" });
  assert.equal(custom.selfPronoun, "ดิฉัน");
  assert.match(sofiaPersonaInstructions({ SOFIA_SELF_PRONOUN: "ดิฉัน" }), /ดิฉัน/);
});

test("Thai-only presentation helper normalizes common feminine endings", () => {
  assert.equal(normalizeSofiaThai("สวัสดีครับ"), "สวัสดีค่ะ");
  assert.equal(normalizeSofiaThai("เข้าใจไหมครับ"), "เข้าใจไหมคะ");
  assert.equal(normalizeSofiaThai("ได้เลยนะครับ"), "ได้เลยนะคะ");
  assert.equal(normalizeSofiaThai("ขอบคุณครับผม"), "ขอบคุณค่ะ");
  assert.equal(normalizeSofiaThai("รับทราบครับ,"), "รับทราบค่ะ,");
  assert.equal(normalizeSofiaThai("มีอะไรให้ช่วยได้บ้างครับ?"), "มีอะไรให้ช่วยได้บ้างคะ?");
  assert.equal(normalizeSofiaThai("พร้อมหรือยังครับ"), "พร้อมหรือยังคะ");
  assert.equal(normalizeSofiaThai("Hello, how can I help you?"), "Hello, how can I help you?");
  assert.equal(normalizeSofiaThai("Hola, ¿cómo puedo ayudarte?"), "Hola, ¿cómo puedo ayudarte?");
  assert.equal(normalizeSofiaThai("Bonjour, comment puis-je vous aider ?"), "Bonjour, comment puis-je vous aider ?");
});

test("self-reference ผม becomes Sofia's configured pronoun", () => {
  assert.equal(normalizeSofiaThai("ผมจะช่วยตรวจสอบให้"), "โซเฟียจะช่วยตรวจสอบให้");
  assert.equal(normalizeSofiaThai("กระผมจะช่วยตรวจสอบให้"), "โซเฟียจะช่วยตรวจสอบให้");
  assert.equal(normalizeSofiaThai("ตอนนี้ผมพร้อมแล้วครับ"), "ตอนนี้โซเฟียพร้อมแล้วค่ะ");
  assert.equal(normalizeSofiaThai("ตัดผมให้หน่อย"), "ตัดผมให้หน่อย");
  assert.equal(normalizeSofiaThai("เส้นผมยาว"), "เส้นผมยาว");
  assert.equal(
    normalizeSofiaThai("ผมจะช่วย", { SOFIA_SELF_PRONOUN: "ดิฉัน" }),
    "ดิฉันจะช่วย",
  );
});

test("does not rewrite quoted text, code, Markdown blockquotes, URLs, or JSON", () => {
  assert.equal(normalizeSofiaThai('ผู้ใช้พูดว่า "ขอบคุณครับ"'), 'ผู้ใช้พูดว่า "ขอบคุณครับ"');
  assert.equal(normalizeSofiaThai("ข้อความอ้างอิง: “สวัสดีครับ”"), "ข้อความอ้างอิง: “สวัสดีครับ”");
  assert.equal(normalizeSofiaThai("ตัวอย่าง: `สวัสดีครับ`"), "ตัวอย่าง: `สวัสดีครับ`");
  assert.equal(normalizeSofiaThai("> ผู้ใช้: สวัสดีครับ\nตอบกลับครับ"), "> ผู้ใช้: สวัสดีครับ\nตอบกลับค่ะ");
  assert.equal(normalizeSofiaThai('{"message":"สวัสดีครับ"}'), '{"message":"สวัสดีครับ"}');
  assert.equal(normalizeSofiaThai("```ts\nconst message = \"ครับ\";\n```"), "```ts\nconst message = \"ครับ\";\n```");
  assert.equal(
    normalizeSofiaThai("ดูที่ https://example.com/ครับ ได้เลยครับ"),
    "ดูที่ https://example.com/ครับ ได้เลยค่ะ",
  );
  assert.equal(presentSofiaReply("รับทราบครับ"), "รับทราบค่ะ");
});

test("user-facing Thai templates never use male particles or pronouns", () => {
  for (const template of userFacingThaiTemplates()) {
    assert.doesNotMatch(template, /ครับ/u, template);
    assert.doesNotMatch(template, /(?:^|[^\u0E00-\u0E7F])ผม(?:$|[^\u0E00-\u0E7F])/u, template);
  }
});

test("source templates outside persona internals contain no ครับ", async () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const files: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) files.push(full);
    }
  }
  await visit(root);
  for (const file of files) {
    if (file.includes(`${path.sep}persona${path.sep}`)) continue;
    // Schedule parsing strips user-typed particles; it is not Sofia's own speech.
    if (file.endsWith(`${path.sep}scheduler${path.sep}parse-schedule.ts`)) continue;
    const text = (await readFile(file, "utf8"))
      .replaceAll("Never use ผม, ครับ, or ครับผม", "")
      .replaceAll("Never use ผม or ครับ", "")
      .replaceAll("never ครับ/ผม", "");
    assert.doesNotMatch(text, /ครับ/u, file);
  }
});
