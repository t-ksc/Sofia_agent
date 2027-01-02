function assertNavigationUrl(input: string): URL {
  let url: URL;
  try { url = new URL(input); }
  catch { throw new Error("Browser navigation requires a valid public HTTP(S) URL."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Browser navigation only supports HTTP and HTTPS URLs.");
  }
  if (url.username || url.password) {
    throw new Error("Browser navigation does not allow embedded URL credentials.");
  }
  return url;
}

export const NAVIGATION_COMMIT_TIMEOUT_MS = 20_000;
export const NAVIGATION_DOM_TIMEOUT_MS = 45_000;
export const NAVIGATION_LOAD_TIMEOUT_MS = 20_000;

export interface NavigationPage {
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  innerText?(selector?: string): Promise<string>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  waitForLoadState?(state: "load" | "domcontentloaded" | "networkidle", options?: Record<string, unknown>): Promise<void>;
}

export interface NavigationResult {
  url: string;
  requestedUrl: string;
  partial: boolean;
  status?: number;
  attempts: string[];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** Alternate public URLs: original, www/non-www, then http/https swaps. */
export function navigationCandidates(input: string): string[] {
  const original = assertNavigationUrl(input);
  const hosts = [original.hostname];
  if (original.hostname.startsWith("www.")) hosts.push(original.hostname.slice(4));
  else if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(original.hostname) && !original.hostname.includes(":")) {
    hosts.push("www." + original.hostname);
  }
  const protocols = original.protocol === "https:" ? ["https:", "http:"] : ["http:", "https:"];
  const candidates: string[] = [];
  for (const protocol of protocols) {
    for (const hostname of hosts) {
      const next = new URL(original.toString());
      next.protocol = protocol;
      next.hostname = hostname;
      try {
        candidates.push(assertNavigationUrl(next.toString()).toString());
      } catch {
        // Skip combinations that fail the public-web URL policy.
      }
    }
  }
  return unique(candidates);
}

export function isNavigationTimeout(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /timeout|timed out|Timeout \d+ms exceeded/i.test(message);
}

export function isTlsNavigationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /CERT|SSL|TLS|ERR_CERT|certificate|unable to verify/i.test(message);
}

export function isHttpNavigationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ERR_HTTP|HTTP ERROR|net::ERR_|NS_ERROR_/i.test(message);
}

export async function pageHasUsableContent(page: NavigationPage): Promise<boolean> {
  try {
    const url = page.url();
    if (url && url !== "about:blank" && url !== "chrome-error://chromewebdata/") {
      const title = (await page.title().catch(() => "")).trim();
      const text = page.innerText
        ? (await page.innerText("body").catch(() => "")).trim()
        : (await page.content().catch(() => "")).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      if (title || text.length >= 20) return true;
      const html = await page.content().catch(() => "");
      return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().length >= 20;
    }
  } catch {
    return false;
  }
  return false;
}

function responseStatus(response: unknown): number | undefined {
  if (!response || typeof response !== "object") return undefined;
  const status = (response as { status?: unknown }).status;
  if (typeof status === "function") {
    try {
      const value = (status as () => unknown).call(response);
      return typeof value === "number" ? value : undefined;
    } catch {
      return undefined;
    }
  }
  return typeof status === "number" ? status : undefined;
}

async function progressiveGoto(page: NavigationPage, url: string): Promise<{ partial: boolean; status?: number }> {
  let response: unknown;
  try {
    response = await page.goto(url, { waitUntil: "commit", timeout: NAVIGATION_COMMIT_TIMEOUT_MS });
  } catch (error) {
    if (await pageHasUsableContent(page)) return { partial: true };
    throw error;
  }

  let partial = false;
  if (page.waitForLoadState) {
    try {
      await page.waitForLoadState("domcontentloaded", { timeout: NAVIGATION_DOM_TIMEOUT_MS });
    } catch (error) {
      if (await pageHasUsableContent(page)) partial = true;
      else throw error;
    }
    try {
      await page.waitForLoadState("load", { timeout: NAVIGATION_LOAD_TIMEOUT_MS });
    } catch {
      if (await pageHasUsableContent(page)) partial = true;
    }
  } else {
    try {
      response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_DOM_TIMEOUT_MS }) ?? response;
    } catch (error) {
      if (await pageHasUsableContent(page)) partial = true;
      else throw error;
    }
  }

  const status = responseStatus(response);
  if (status && status >= 400 && !(await pageHasUsableContent(page))) {
    throw new Error("HTTP " + status + " while opening " + url);
  }
  return { partial, ...(status !== undefined ? { status } : {}) };
}

/**
 * Open a public URL with progressive waits, partial-content recovery, and
 * www/protocol retries. TLS failures are reported so the caller can retry
 * with a relaxed certificate context.
 */
export async function navigateRobustly(page: NavigationPage, input: string): Promise<NavigationResult> {
  const candidates = navigationCandidates(input);
  const attempts: string[] = [];
  let lastError: unknown;
  for (const candidate of candidates) {
    attempts.push(candidate);
    try {
      const result = await progressiveGoto(page, candidate);
      return {
        url: page.url() || candidate,
        requestedUrl: input,
        partial: result.partial,
        attempts,
        ...(result.status !== undefined ? { status: result.status } : {}),
      };
    } catch (error) {
      lastError = error;
      if (await pageHasUsableContent(page)) {
        return {
          url: page.url() || candidate,
          requestedUrl: input,
          partial: true,
          attempts,
        };
      }
      if (isTlsNavigationError(error)) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error("Browser navigation failed.");
}
