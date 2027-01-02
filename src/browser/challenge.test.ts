import assert from "node:assert/strict";
import test from "node:test";
import { detectBlockedPage } from "./challenge.js";
import { fallbackSearchUrls, isSearchTask } from "./search-fallback.js";

test("detects Google sorry, CAPTCHA, Cloudflare, HTTP bot walls, and consent pages", () => {
  assert.equal(detectBlockedPage({ url: "https://www.google.com/sorry/index?continue=https://www.google.com/search?q=weather" }).blocked, true);
  const unusual = detectBlockedPage({ url: "https://www.google.com/search?q=x", content: "Our systems have detected unusual traffic" });
  const captcha = detectBlockedPage({ url: "https://example.com", content: "Please verify you are human g-recaptcha" });
  const cloudflare = detectBlockedPage({ url: "https://example.com", title: "Just a moment...", content: "Checking your browser Cloudflare" });
  const httpBlock = detectBlockedPage({ url: "https://example.com", status: 429 });
  const consent = detectBlockedPage({ url: "https://consent.google.com/m?continue=https://www.google.com" });
  assert.equal(unusual.blocked && unusual.kind, "bot_wall");
  assert.equal(captcha.blocked && captcha.kind, "captcha");
  assert.equal(cloudflare.blocked && cloudflare.kind, "bot_wall");
  assert.equal(httpBlock.blocked && httpBlock.kind, "http_block");
  assert.equal(consent.blocked && consent.kind, "consent");
  assert.equal(detectBlockedPage({ url: "https://html.duckduckgo.com/html/?q=weather", content: "Rayong 31C" }).blocked, false);
});

test("search fallbacks skip Google and include weather sources", () => {
  assert.equal(isSearchTask("open Google and search weather in Rayong"), true);
  const urls = fallbackSearchUrls("open Google and search weather in Rayong");
  assert.equal(urls.some((url) => url.includes("google.com")), false);
  assert.equal(urls[0]?.startsWith("https://html.duckduckgo.com/html/?q="), true);
  assert.equal(urls.some((url) => url.includes("bing.com")), true);
  assert.equal(urls.some((url) => url.includes("tmd.go.th")), true);
});
