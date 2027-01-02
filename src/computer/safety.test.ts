import assert from "node:assert/strict";
import test from "node:test";
import { detectBotWall, detectCaptcha } from "./safety.js";

test("detects Cloudflare browser verification interstitials", () => {
  assert.equal(detectBotWall("Just a moment... Checking your browser before accessing apnews.com"), true);
  assert.equal(detectBotWall("กำลังตรวจสอบความปลอดภัย Cloudflare"), true);
});

test("does not pause ordinary pages merely because they mention Cloudflare", () => {
  assert.equal(detectBotWall("This website uses Cloudflare for content delivery."), false);
});

test("keeps CAPTCHA detection separate from bot-wall detection", () => {
  assert.equal(detectCaptcha("Please verify you are human with reCAPTCHA"), true);
  assert.equal(detectBotWall("Please verify you are human with reCAPTCHA"), false);
});
