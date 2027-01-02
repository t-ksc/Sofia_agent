export type PageBlockKind = "captcha" | "bot_wall" | "consent" | "http_block";

export interface PageBlock {
  blocked: true;
  kind: PageBlockKind;
  reason: string;
}

export interface PageClear {
  blocked: false;
}

export type PageBlockResult = PageBlock | PageClear;

const CONSENT_HOST = /(?:^|\.)consent\.google\./i;
const SORRY_PATH = /\/sorry(?:\/|$)/i;

export function detectBlockedPage(input: {
  url?: string;
  title?: string;
  content?: string;
  status?: number;
}): PageBlockResult {
  const url = input.url ?? "";
  const title = input.title ?? "";
  const content = input.content ?? "";
  const text = (title + "\n" + content).toLowerCase();
  let host = "";
  let path = "";
  try {
    const parsed = new URL(url);
    host = parsed.hostname.toLowerCase();
    path = parsed.pathname;
  } catch {
    // Keep raw URL text for pattern checks below.
  }

  if (input.status === 403 || input.status === 429) {
    return { blocked: true, kind: "http_block", reason: "HTTP " + input.status + " bot wall" };
  }
  if (CONSENT_HOST.test(host) || /before you continue to google|consent\.google|ยอมรับทั้งหมด|reject all|accept all/i.test(text) && /google/i.test(host + url)) {
    return { blocked: true, kind: "consent", reason: "Consent wall" };
  }
  if (
    SORRY_PATH.test(path) ||
    /google\.[^/]+\/sorry/i.test(url) ||
    /unusual traffic|our systems have detected|automated queries|sorry\/index/i.test(text)
  ) {
    return { blocked: true, kind: "bot_wall", reason: "Search engine unusual-traffic interstitial" };
  }
  if (/recaptcha|hcaptcha|g-recaptcha|h-captcha|captcha/i.test(text) && /verify|robot|human|challenge/i.test(text)) {
    return { blocked: true, kind: "captcha", reason: "CAPTCHA challenge" };
  }
  if (/just a moment|attention required|cf-browser-verification|checking your browser|cloudflare/i.test(text) && /cloudflare|just a moment|attention required/i.test(text)) {
    return { blocked: true, kind: "bot_wall", reason: "Cloudflare or bot interstitial" };
  }
  if (/access denied|request blocked|bot detection|please enable javascript and cookies/i.test(text) && text.length < 4_000) {
    return { blocked: true, kind: "bot_wall", reason: "Access denied or bot wall" };
  }
  return { blocked: false };
}

export function isBlockedObservationPreview(preview: string): boolean {
  if (/"blocked_by_site"\s*:\s*true/.test(preview)) return true;
  if (/google\.[^/\s]+\/sorry|unusual traffic|g-recaptcha|hcaptcha|just a moment|attention required|consent\.google/i.test(preview)) {
    return true;
  }
  return detectBlockedPage({
    url: preview.match(/https?:\/\/[^\s"'<>]+/)?.[0],
    content: preview,
  }).blocked;
}

export const CONSENT_BUTTON_TEXTS = [
  "Accept all",
  "Reject all",
  "I agree",
  "Accept",
  "Reject",
  "ยอมรับทั้งหมด",
  "ปฏิเสธทั้งหมด",
  "ยอมรับ",
];
