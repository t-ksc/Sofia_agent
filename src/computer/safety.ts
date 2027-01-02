import type { ComputerAction, SafetyToolName } from "./types.js";

const SEND_PATTERN = /(?:\bsend\b|\bsubmit\b|\bemail\b|\be-mail\b|\bmessage\b|โพสต์|ส่งข้อความ|ส่งอีเมล|ส่งเมล|\btweet\b|\bpost\b)/i;
const PURCHASE_PATTERN = /(?:buy|purchase|checkout|pay|payment|order|subscribe|ซื้อ|ชำระ|จ่าย|สั่งซื้อ)/i;
const DELETE_PATTERN = /(?:delete permanently|permanently delete|empty trash|empty recycle|ลบถาวร|ลบไฟล์)/i;
const CAPTCHA_PATTERN = /(?:captcha|recaptcha|hcaptcha|cf-turnstile|i.?m not a robot|verify you are human)/i;

export type SafetyKind = "send" | "purchase" | "delete" | "captcha";

export interface SafetyHit {
  kind: SafetyKind;
  toolName: SafetyToolName | "computer.captcha";
  reason: string;
}

export function detectCaptcha(text: string): boolean {
  return CAPTCHA_PATTERN.test(text);
}

const BOT_WALL_PATTERN = /(?:just a moment|checking your browser|attention required|cf-browser-verification|enable javascript and cookies|unusual traffic|automated queries|cloudflare.{0,160}(?:security|checking|verification|challenge|ตรวจสอบ|ความปลอดภัย)|(?:security|checking|verification|challenge|ตรวจสอบ|ความปลอดภัย).{0,160}cloudflare)/i;

export function detectBotWall(text: string): boolean {
  return BOT_WALL_PATTERN.test(text);
}

export function classifySafety(action: ComputerAction, context: string): SafetyHit | undefined {
  const haystack = [
    context,
    action.type,
    "text" in action ? action.text : "",
    "selector" in action ? action.selector ?? "" : "",
    "name" in action ? action.name ?? "" : "",
    "url" in action ? action.url : "",
    "key" in action ? action.key : "",
  ].join(" ");

  if (detectCaptcha(haystack)) {
    return { kind: "captcha", toolName: "computer.captcha", reason: "CAPTCHA or human-verification challenge detected." };
  }
  if (action.type === "click" || action.type === "key" || action.type === "type") {
    if (DELETE_PATTERN.test(haystack)) {
      return { kind: "delete", toolName: "computer.delete", reason: "Permanent delete requires owner review." };
    }
    if (PURCHASE_PATTERN.test(haystack)) {
      return { kind: "purchase", toolName: "computer.purchase", reason: "Purchase or payment requires owner review." };
    }
    if (SEND_PATTERN.test(haystack) && (action.type === "click" || (action.type === "key" && /enter/i.test(action.key)))) {
      return { kind: "send", toolName: "computer.send", reason: "Sending a message or email requires owner review." };
    }
  }
  return undefined;
}

export function isSafetyToolName(name: string): name is SafetyToolName {
  return name === "computer.send" || name === "computer.purchase" || name === "computer.delete";
}
