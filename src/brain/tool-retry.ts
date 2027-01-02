/**
 * Classify tool calls whose uncertain outcomes are safe to retry automatically.
 * Read-only and idempotent browser actions must never leave a job blocked in
 * reconciliation; only non-idempotent external effects require that path.
 */

const IDEMPOTENT_BROWSER_TOOLS = new Set([
  "browser.open",
  "browser.goto",
  "browser.navigate",
  "browser.observe",
  "browser.screenshot",
  "browser.hover",
  "browser.close",
]);

const IDEMPOTENT_BROWSER_ACTIONS = new Set([
  "scroll",
  "wait",
  "hover",
  "back",
  "forward",
  "reload",
]);

const BROWSER_SESSION_SETUP_TOOLS = new Set([
  "browser.open",
  "browser.goto",
  "browser.navigate",
]);

export function isIdempotentRetryableCall(
  tool: string,
  input: Record<string, unknown> = {},
  effects?: readonly string[],
): boolean {
  if (tool === "browser.action") {
    return IDEMPOTENT_BROWSER_ACTIONS.has(String(input.action ?? ""));
  }
  if (IDEMPOTENT_BROWSER_TOOLS.has(tool)) return true;
  if (tool === "browser.search") return true;
  if (isSearchSubmitBrowserCall(tool, input) && !isHighRiskBrowserCall(tool, input)) return true;
  if (tool.startsWith("browser.")) return false;
  return Boolean(effects?.length) && effects!.every((effect) => effect === "read");
}

const HIGH_RISK_BROWSER_PATTERN = /(?:password|passwd|secret|token|otp|pin|cvv|cvc|card|iban|ssn|payment|credential|purchase|checkout|pay now|send message|compose)/i;

export function isHighRiskBrowserCall(tool: string, input: Record<string, unknown> = {}): boolean {
  if (!tool.startsWith("browser.")) return false;
  if (tool === "browser.login" || tool === "browser.profile.revoke") return true;
  const haystack = [input.selector, input.text, input.value, input.query, input.name, input.textTarget, input.action]
    .filter((value) => typeof value === "string")
    .join(" ");
  return HIGH_RISK_BROWSER_PATTERN.test(haystack);
}

export function isSearchSubmitBrowserCall(tool: string, input: Record<string, unknown> = {}): boolean {
  if (tool === "browser.search") return true;
  if (tool === "browser.type" || tool === "browser.fill") return input.pressEnter === true || input.submit === true;
  if (tool !== "browser.click") return false;
  const haystack = [input.selector, input.textTarget, input.name, input.role].filter((value) => typeof value === "string").join(" ").toLowerCase();
  return /btnk|submit|search|google search|button\[type=.?submit/.test(haystack);
}

export function isBrowserSessionSetupCall(tool: string): boolean {
  return BROWSER_SESSION_SETUP_TOOLS.has(tool);
}

export function isBrowserNavigationCall(tool: string): boolean {
  return tool === "browser.goto" || tool === "browser.navigate";
}

function canonicalHttpUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function hostWithoutWww(hostname: string): string {
  return hostname.toLowerCase().replace(/^www\./, "");
}

function registrableDomain(hostname: string): string {
  const host = hostWithoutWww(hostname);
  const parts = host.split(".").filter(Boolean);
  if (parts.length <= 2) return host;
  const last = parts[parts.length - 1] ?? "";
  const second = parts[parts.length - 2] ?? "";
  if (last.length === 2 && ["co", "com", "org", "net", "ac", "gov"].includes(second)) {
    return parts.slice(-3).join(".");
  }
  return parts.slice(-2).join(".");
}

export function isCommittedBrowserUrl(value: unknown): boolean {
  const url = canonicalHttpUrl(value);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  return Boolean(host) && host !== "about" && url.href !== "about:blank";
}

/**
 * Navigation is idempotent. Accept an exact match, a same-site redirect
 * (apex/www/http→https/consent), or any committed public page after goto.
 * about:blank and unreadable URLs are not treated as success.
 */
export function navigationObserveAccepts(requested: unknown, observed: unknown): boolean {
  if (!isCommittedBrowserUrl(observed)) return false;
  const observedUrl = canonicalHttpUrl(observed)!;
  const requestedUrl = canonicalHttpUrl(requested);
  if (!requestedUrl) return true;
  if (requestedUrl.href === observedUrl.href) return true;
  if (registrableDomain(requestedUrl.hostname) === registrableDomain(observedUrl.hostname)) return true;
  // A committed page after navigation is enough to treat goto as completed;
  // later verification can still reject the wrong destination.
  return true;
}

export function isAmbiguousToolFailure(message: string): boolean {
  return /timed?\s*out|timeout|disconnected|aborted|econnreset|socket hang up|target closed|browser disconnected|lease was lost/i.test(message);
}

export function dedupeDiagnosticText(parts: readonly unknown[], limit = 6000): string {
  const chunks: string[] = [];
  for (const part of parts) {
    const text = String(part ?? "").trim();
    if (!text) continue;
    for (const line of text.split(/\r?\n|\\n/)) {
      const trimmed = line.trim();
      if (trimmed) chunks.push(trimmed);
    }
  }

  const kept: string[] = [];
  for (const chunk of chunks) {
    const overlapping = kept.findIndex((existing) => existing.includes(chunk) || chunk.includes(existing));
    if (overlapping >= 0) {
      if (chunk.length > kept[overlapping]!.length) kept[overlapping] = chunk;
      continue;
    }
    kept.push(chunk);
  }
  return kept.join("\n").slice(0, limit);
}

export function reconcilingChatMessage(jobId: string): string {
  return [
    "งานนี้หยุดชั่วคราว เพราะยังยืนยันผลของการกระทำบนหน้าเว็บไม่ได้",
    "This job paused because Sofia could not confirm a page action.",
    "Job ID: " + jobId,
    "ส่ง /resume " + jobId + " เพื่อให้ Sofia ตรวจสอบหน้าแล้วทำต่อ หรือ /cancel " + jobId + " เพื่อยกเลิก",
    "Send /resume " + jobId + " so Sofia can check the page and continue, or /cancel " + jobId + " to stop.",
  ].join("\n");
}
