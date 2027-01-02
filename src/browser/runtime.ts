import os from "node:os";
import path from "node:path";
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { connect as connectTcp, isIP, type Socket } from "node:net";
import { lookup } from "node:dns/promises";
import { browserHostIsAllowed, normalizeHostToken } from "../security/host-policy.js";
import { attachHttpServerGuards, attachSocketErrorHandler, destroyPeer } from "../platform/socket-guard.js";
import { loadBrowserStorageState, saveBrowserStorageState } from "./cookie-store.js";
import { noteBrowserCrash, registerBrowserSession, unregisterBrowserSession } from "./session-registry.js";
import { compactEvidenceText } from "../brain/evidence-compact.js";
import { isTlsNavigationError, navigateRobustly } from "./navigation.js";
import { extractPdfText } from "./pdf.js";

export function browserLocale(): string {
  return process.env.SOFIA_BROWSER_LOCALE?.trim() || "th-TH";
}

export function browserTimezone(): string {
  return process.env.SOFIA_BROWSER_TIMEZONE?.trim() || "Asia/Bangkok";
}

export function desktopChromeUserAgent(version?: string): string {
  const chrome = version?.match(/(\d+\.\d+\.\d+\.\d+)/)?.[1] ?? version?.match(/(\d+\.\d+\.\d+)/)?.[1] ?? "131.0.6778.85";
  return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/" + chrome + " Safari/537.36";
}

export function browserContextOptions(storageState?: string, version?: string, ignoreHTTPSErrors = false): Record<string, unknown> {
  const locale = browserLocale();
  return {
    locale,
    timezoneId: browserTimezone(),
    userAgent: desktopChromeUserAgent(version),
    viewport: { width: 1366, height: 768 },
    extraHTTPHeaders: { "Accept-Language": locale + ",th;q=0.9,en;q=0.8" },
    ignoreHTTPSErrors,
    acceptDownloads: true,
    ...(storageState ? { storageState } : {}),
  };
}

export interface BrowserPageState {
  url: string;
  title: string;
  text: string;
  elements: string[];
}

export interface BrowserActionTarget {
  selector?: string;
  text?: string;
  role?: string;
  name?: string;
  frame?: string;
  x?: number;
  y?: number;
}

export interface BrowserPage {
  id: string;
  url(): Promise<string>;
  title(): Promise<string>;
  content(): Promise<string>;
  goto(url: string): Promise<void>;
  click(selector: string): Promise<void>;
  type(selector: string, text: string): Promise<void>;
  select(selector: string, value: string): Promise<void>;
  scroll(x: number, y: number): Promise<void>;
  wait(ms: number): Promise<void>;
  press(selector: string, key: string): Promise<void>;
  back(): Promise<void>;
  forward(): Promise<void>;
  reload(): Promise<void>;
  screenshot(): Promise<string>;
  close(): Promise<void>;
  fill?(selector: string, text: string): Promise<void>;
  hover?(target: BrowserActionTarget): Promise<void>;
  clickTarget?(target: BrowserActionTarget): Promise<void>;
  typeTarget?(target: BrowserActionTarget, text: string): Promise<void>;
  state?(): Promise<BrowserPageState>;
  setDialogAction?(action: "accept" | "dismiss", promptText?: string): void;
  /** Click a visible cookie/consent accept or close button, if one exists. Returns the label clicked. */
  dismissConsent?(labels: readonly string[]): Promise<string | undefined>;
  drag?(from: BrowserActionTarget, to: BrowserActionTarget): Promise<void>;
  setChecked?(target: BrowserActionTarget, checked: boolean): Promise<void>;
  upload?(selector: string, files: string[]): Promise<void>;
  download?(selector?: string): Promise<{ path: string; suggestedFilename: string }>;
  readPdf?(): Promise<{ url: string; text: string }>;
  accessibility?(): Promise<unknown>;
}

export interface BrowserSession {
  id: string;
  newPage(): Promise<BrowserPage>;
  close(): Promise<void>;
  isClosed?(): boolean;
  pages?(): BrowserPage[];
}

export interface BrowserLaunchOptions {
  profileDirectory?: string;
  headless?: boolean;
  cookieProfileId?: string;
}

export interface BrowserRuntime {
  launch(options?: BrowserLaunchOptions): Promise<BrowserSession>;
}

export interface PlaywrightBrowserRuntimeOptions {
  headless?: boolean;
  allowedHosts?: readonly string[];
  loadPlaywright?: () => Promise<PlaywrightModule>;
  cookieProfileId?: string;
}

export interface PlaywrightModule {
  chromium: {
    launch(options: Record<string, unknown>): Promise<PlaywrightBrowserHandle>;
    launchPersistentContext(directory: string, options: Record<string, unknown>): Promise<PlaywrightContextHandle>;
  };
}

export interface PlaywrightBrowserHandle {
  on?(event: "disconnected", listener: () => void): void;
  newContext(options?: Record<string, unknown>): Promise<PlaywrightContextHandle>;
  close(): Promise<void>;
  isConnected?(): boolean;
  version?(): string;
}

export interface PlaywrightContextHandle {
  browser(): PlaywrightBrowserHandle | null;
  newPage(): Promise<PlaywrightPageHandle>;
  route(pattern: string, handler: (route: PlaywrightRouteHandle) => Promise<void>): Promise<void>;
  close(): Promise<void>;
  on?(event: "close" | "page", listener: ((page?: PlaywrightPageHandle) => void) | (() => void)): void;
  storageState?(): Promise<unknown>;
}

export interface PlaywrightPageHandle {
  setDefaultTimeout(timeout: number): void;
  setDefaultNavigationTimeout(timeout: number): void;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  locator(selector: string): PlaywrightLocatorHandle;
  getByText?(text: string, options?: Record<string, unknown>): PlaywrightLocatorHandle;
  getByRole?(role: string, options?: Record<string, unknown>): PlaywrightLocatorHandle;
  frameLocator?(selector: string): { locator(selector: string): PlaywrightLocatorHandle };
  keyboard?: { press(key: string): Promise<void> };
  mouse: { wheel(x: number, y: number): Promise<void>; click?(x: number, y: number): Promise<void>; move?(x: number, y: number): Promise<void>; down?(): Promise<void>; up?(): Promise<void> };
  on?(event: "dialog" | "popup", listener: (payload: any) => void): void;
  innerText?(selector?: string): Promise<string>;
  waitForTimeout(ms: number): Promise<void>;
  waitForLoadState?(state?: "load" | "domcontentloaded" | "networkidle", options?: Record<string, unknown>): Promise<void>;
  waitForEvent?(event: "download", options?: Record<string, unknown>): Promise<{ suggestedFilename(): string; path(): Promise<string | null>; saveAs(path: string): Promise<void> }>;
  evaluate?<T>(fn: string | ((...args: never[]) => T), arg?: unknown): Promise<T>;
  accessibility?: { snapshot(options?: Record<string, unknown>): Promise<unknown> };
  setInputFiles?(selector: string, files: string | string[]): Promise<void>;
  goBack(options?: Record<string, unknown>): Promise<unknown>;
  goForward(options?: Record<string, unknown>): Promise<unknown>;
  reload(options?: Record<string, unknown>): Promise<unknown>;
  screenshot(options?: Record<string, unknown>): Promise<Buffer>;
  close(): Promise<void>;
}

export interface PlaywrightLocatorHandle {
  click(options?: Record<string, unknown>): Promise<void>;
  fill(text: string, options?: Record<string, unknown>): Promise<void>;
  selectOption?(value: string, options?: Record<string, unknown>): Promise<unknown>;
  press(key: string, options?: Record<string, unknown>): Promise<void>;
  hover?(options?: Record<string, unknown>): Promise<void>;
  check?(options?: Record<string, unknown>): Promise<void>;
  uncheck?(options?: Record<string, unknown>): Promise<void>;
  setInputFiles?(files: string | string[], options?: Record<string, unknown>): Promise<void>;
  boundingBox?(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  filter?(options: { visible?: boolean; hasText?: string | RegExp }): PlaywrightLocatorHandle;
  first?(): PlaywrightLocatorHandle;
  nth?(index: number): PlaywrightLocatorHandle;
  count?(): Promise<number>;
  isVisible?(): Promise<boolean>;
  isEnabled?(): Promise<boolean>;
}

export interface PlaywrightRouteHandle {
  request(): { url(): string };
  continue(): Promise<void>;
  abort(reason?: string): Promise<void>;
}

const PAGE_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 60_000;
export const BROWSER_DISCONNECTED_MESSAGE = "Browser disconnected unexpectedly. Call browser.open to start a new session.";
export const BROWSER_SESSION_CLOSED_MESSAGE = "Browser session is closed. Call browser.open to start a new session.";

function isPrivateIpv4(host: string): boolean {
  const octets = host.split(".").map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const a = octets[0] ?? -1;
  const b = octets[1] ?? -1;
  const c = octets[2] ?? -1;
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (
      (b === 0) || (b === 2 && c === 0) ||
      (b === 31 && c === 196) ||
      (b === 52 && c === 193) ||
      (b === 88 && c === 99) ||
      (b === 168) ||
      (b === 175 && c === 48)
    )) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113);
}

function isPrivateIpv6(host: string): boolean {
  const value = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd") ||
      value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea") ||
      value.startsWith("feb") || value.startsWith("ff") || value.startsWith("2001:db8:") ||
      // NAT64 translation prefixes can encode IPv4 destinations; do not let a
      // public-looking IPv6 literal become a route to an internal IPv4 address.
      value.startsWith("64:ff9b:") ||
      value.startsWith("2002:") || value.startsWith("3fff:")) return true;
  // IANA special-purpose IPv6 block 2001:0000::/23 includes Teredo, benchmarking,
  // and other non-public ranges. A compressed zero second hextet is also in-range.
  if (value.startsWith("2001:")) {
    const second = value.slice(5).split(":")[0] ?? "";
    if (second === "" || (/^[0-9a-f]{1,4}$/i.test(second) && Number.parseInt(second, 16) <= 0x01ff)) return true;
  }
  if (value.startsWith("::ffff:")) {
    const mapped = value.slice(7);
    if (mapped.includes(".")) return isPrivateIpv4(mapped);
    return true;
  }
  // Only global-unicast IPv6 (2000::/3) is accepted.
  return !/^[23][0-9a-f]{0,3}:/i.test(value);
}

export function normalizeBrowserHost(host: string): string {
  return normalizeHostToken(host);
}

/**
 * Empty allowlists, '*', and 'any' keep public-web behavior. A real hostname
 * list matches an exact hostname or any subdomain of that hostname. IP literals
 * match exactly so an allowlisted address cannot be widened by suffix rules.
 * This list is SOFIA_BROWSER_ALLOWED_HOSTS, not the generic network allowlist.
 */
export function isBrowserHostAllowed(host: string, allowedHosts: readonly string[] = []): boolean {
  return browserHostIsAllowed(host, allowedHosts);
}

export function assertBrowserHostAllowed(host: string, allowedHosts: readonly string[] = []): void {
  if (!isBrowserHostAllowed(host, allowedHosts)) {
    const blockedHost = normalizeBrowserHost(host) || "<empty>";
    console.error("[Sofia] browser.host_blocked " + JSON.stringify({
      policy: "SOFIA_BROWSER_ALLOWED_HOSTS",
      host: blockedHost,
    }));
    throw new Error("Browser navigation host is not allowlisted.");
  }
}

/**
 * Prevent direct navigation to local/private targets and non-web URL schemes.
 * This is a defense-in-depth URL check, not a replacement for network egress
 * controls when running agents against untrusted websites.
 */
export function assertSafeBrowserUrl(input: string): URL {
  let url: URL;
  try { url = new URL(input); }
  catch { throw new Error("Browser navigation requires a valid public HTTP(S) URL."); }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Browser navigation only supports HTTP and HTTPS URLs.");
  }
  if (url.username || url.password) {
    throw new Error("Browser navigation does not allow embedded URL credentials.");
  }

  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const effectivePort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if ((url.protocol === "http:" && effectivePort !== 80) || (url.protocol === "https:" && effectivePort !== 443)) {
    throw new Error("Browser navigation only supports standard HTTP port 80 and HTTPS port 443.");
  }
  if (!host || host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".test") ||
      host.endsWith(".example") || host.endsWith(".invalid") ||
      host === "metadata.google.internal" || host === "metadata") {
    throw new Error("Browser navigation to local or internal hosts is blocked.");
  }

  const ipVersion = isIP(host.replace(/^\[|\]$/g, ""));
  if ((ipVersion === 4 && isPrivateIpv4(host)) || (ipVersion === 6 && isPrivateIpv6(host))) {
    throw new Error("Browser navigation to private or non-public IP addresses is blocked.");
  }
  return url;
}

export async function resolvePublicHostAddress(host: string): Promise<string> {
  const normalized = host.replace(/^\[|\]$/g, "");
  const literalFamily = isIP(normalized);
  if (literalFamily === 4 && isPrivateIpv4(normalized)) throw new Error("Browser egress to private or non-public IP addresses is blocked.");
  if (literalFamily === 6 && isPrivateIpv6(normalized)) throw new Error("Browser egress to private or non-public IP addresses is blocked.");
  if (literalFamily !== 0) return normalized;
  let addresses: Array<{ address: string; family: number }>;
  try {
    addresses = await lookup(normalized, { all: true, verbatim: true });
  } catch {
    throw new Error("Browser navigation host could not be resolved safely.");
  }
  if (addresses.length === 0) throw new Error("Browser navigation host has no public address.");
  for (const item of addresses) {
    const address = item.address.toLowerCase();
    const family = isIP(address);
    if ((family === 4 && isPrivateIpv4(address)) || (family === 6 && isPrivateIpv6(address)) || family === 0) {
      throw new Error("Browser navigation to a host resolving to private or non-public IP addresses is blocked.");
    }
  }
  const selected = addresses.find((item) => item.family === 4)?.address ?? addresses[0]?.address;
  if (!selected) throw new Error("Browser navigation host has no public address.");
  return selected;
}

async function assertPublicResolvedHost(host: string): Promise<void> {
  await resolvePublicHostAddress(host);
}

export async function assertBrowserRequestAllowed(input: string, allowedHosts: readonly string[] = []): Promise<URL> {
  const url = assertSafeBrowserUrl(input);
  assertBrowserHostAllowed(url.hostname, allowedHosts);
  await assertPublicResolvedHost(url.hostname);
  return url;
}

export function createBrowserRouteHandler(allowedHosts: readonly string[] = []) {
  return async (route: PlaywrightRouteHandle): Promise<void> => {
    try {
      await assertBrowserRequestAllowed(route.request().url(), allowedHosts);
      await route.continue();
    } catch {
      await route.abort("blockedbyclient");
    }
  };
}

/**
 * Chromium flags for headless Linux containers. `/dev/shm` is often too small
 * for Chromium, so `--disable-dev-shm-usage` is always set. `--no-sandbox` is
 * added only when the process UID is 0: Chromium refuses to start as root with
 * the sandbox enabled, which is the default user of the official Playwright
 * image unless the platform overrides it. Non-root processes keep the sandbox.
 */
export function chromiumContainerLaunchArgs(uid: number | undefined = typeof process.getuid === "function" ? process.getuid() : undefined): string[] {
  const args = [
    "--disable-quic",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-dev-shm-usage",
  ];
  if (uid === 0) args.push("--no-sandbox");
  return args;
}

export interface BrowserEgressProxy {
  readonly url: string;
  close(): Promise<void>;
}

function sendProxyError(response: ServerResponse, status: number, message: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
  response.end(message);
}

function sendSocketError(socket: Socket, status: number): void {
  if (!socket.destroyed) {
    const reason = status === 403 ? "Forbidden" : "Bad Gateway";
    socket.end("HTTP/1.1 " + status + " " + reason + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  }
}

/**
 * Local egress proxy that resolves and validates a hostname, then connects to
 * the selected numeric IP address. This closes the DNS-check/connect TOCTOU
 * gap left by validating a URL while letting Chromium resolve the hostname.
 */
export async function createBrowserEgressProxy(allowedHosts: readonly string[] = []): Promise<BrowserEgressProxy> {
  let closed = false;
  const clientSockets = new Set<Socket>();
  const upstreamSockets = new Set<Socket>();
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const target = assertSafeBrowserUrl(request.url ?? "");
        if (target.protocol !== "http:") throw new Error("Only HTTP proxy requests are supported without CONNECT.");
        if ((target.port ? Number(target.port) : 80) !== 80) throw new Error("Only standard HTTP port 80 is allowed.");
        assertBrowserHostAllowed(target.hostname, allowedHosts);
        const address = await resolvePublicHostAddress(target.hostname);
        if (closed || request.destroyed) return;
        const headers: OutgoingHttpHeaders = { ...request.headers, host: target.host };
        delete headers["proxy-authorization"];
        delete headers["proxy-connection"];
        const upstream = httpRequest({
          hostname: address,
          family: isIP(address),
          port: 80,
          method: request.method,
          path: target.pathname + target.search,
          headers,
          timeout: 15_000,
        }, (upstreamResponse) => {
          upstreamResponse.on("error", () => {
            destroyPeer(response.socket ?? undefined);
          });
          if (!response.headersSent) {
            response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          }
          upstreamResponse.pipe(response);
        });
        upstream.setTimeout(15_000, () => upstream.destroy(new Error("Browser upstream request timed out.")));
        upstream.on("socket", (socket) => {
          const upstreamSocket = socket as Socket;
          attachSocketErrorHandler(upstreamSocket, () => destroyPeer(request.socket));
          upstreamSockets.add(upstreamSocket);
          upstreamSocket.once("close", () => upstreamSockets.delete(upstreamSocket));
        });
        upstream.on("error", (error) => {
          sendProxyError(response, 502, String(error));
          destroyPeer(request.socket);
        });
        request.on("error", () => {
          upstream.destroy();
          destroyPeer(response.socket ?? undefined);
        });
        response.on("error", () => {
          upstream.destroy();
          destroyPeer(request.socket);
        });
        request.pipe(upstream);
      } catch (error) {
        sendProxyError(response, 403, error instanceof Error ? error.message : "Browser egress request blocked.");
      }
    })();
  });

  attachHttpServerGuards(server);

  server.on("connection", (rawSocket) => {
    const socket = rawSocket as Socket;
    attachSocketErrorHandler(socket);
    clientSockets.add(socket);
    socket.once("close", () => clientSockets.delete(socket));
  });

  server.on("connect", (request: IncomingMessage, rawSocket, head: Buffer) => {
    const client = rawSocket as Socket;
    attachSocketErrorHandler(client);
    request.on("error", () => destroyPeer(client));
    void (async () => {
      try {
        const target = assertSafeBrowserUrl("https://" + (request.url ?? "") + "/");
        if ((target.port ? Number(target.port) : 443) !== 443) throw new Error("Only standard HTTPS port 443 is allowed.");
        assertBrowserHostAllowed(target.hostname, allowedHosts);
        const address = await resolvePublicHostAddress(target.hostname);
        if (closed || client.destroyed) return;
        const upstream = connectTcp({ host: address, family: isIP(address), port: 443 });
        attachSocketErrorHandler(upstream, () => destroyPeer(client));
        attachSocketErrorHandler(client, () => destroyPeer(upstream));
        upstreamSockets.add(upstream);
        upstream.once("close", () => upstreamSockets.delete(upstream));
        let connected = false;
        upstream.on("error", () => {
          if (!connected) sendSocketError(client, 502);
          else destroyPeer(client);
        });
        client.on("error", () => destroyPeer(upstream));
        upstream.once("connect", () => {
          connected = true;
          if (client.destroyed) {
            destroyPeer(upstream);
            return;
          }
          client.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: Sofia\r\n\r\n");
          if (head.length > 0) upstream.write(head);
          upstream.pipe(client);
          client.pipe(upstream);
        });
      } catch {
        sendSocketError(client, 403);
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Could not bind the browser egress proxy.");
  }
  return {
    url: "http://127.0.0.1:" + address.port,
    async close() {
      closed = true;
      for (const socket of clientSockets) socket.destroy();
      for (const socket of upstreamSockets) socket.destroy();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}

async function defaultLoadPlaywright(): Promise<PlaywrightModule> {
  const load = new Function("return import('playwright')") as () => Promise<PlaywrightModule>;
  return load();
}

function disconnectedError(): Error {
  return new Error(BROWSER_DISCONNECTED_MESSAGE);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isStrictModeViolation(error: unknown): boolean {
  return /strict mode violation/i.test(errorMessage(error));
}

function isSubmitLikeTarget(target: { selector?: string; text?: string; role?: string; name?: string }): boolean {
  const haystack = [target.selector, target.text, target.role, target.name].filter(Boolean).join(" ").toLowerCase();
  return /btnk|submit|search|google search|button\[type=.?submit/.test(haystack);
}

async function locatorIsUsable(locator: PlaywrightLocatorHandle): Promise<boolean> {
  if (locator.isVisible && !(await locator.isVisible().catch(() => false))) return false;
  if (locator.isEnabled && !(await locator.isEnabled().catch(() => true))) return false;
  return true;
}

async function firstVisibleEnabled(locator: PlaywrightLocatorHandle): Promise<PlaywrightLocatorHandle | undefined> {
  const visible = locator.filter ? locator.filter({ visible: true }) : locator;
  if (visible.count && visible.nth) {
    const total = await visible.count().catch(() => 0);
    for (let index = 0; index < total; index += 1) {
      const candidate = visible.nth(index);
      if (await locatorIsUsable(candidate)) return candidate;
    }
  }
  const candidate = visible.first ? visible.first() : visible;
  return (await locatorIsUsable(candidate)) ? candidate : undefined;
}

function isSearchBoxSelector(selector?: string): boolean {
  if (!selector) return true;
  return /name=['"]?q\b|type=['"]?search|name=['"]?search|combobox|searchbox|textarea\[name=['"]q['"]\]/i.test(selector);
}

async function preferredSearchLocator(
  page: PlaywrightPageHandle,
  selector?: string,
): Promise<PlaywrightLocatorHandle | undefined> {
  if (!page.getByRole || !isSearchBoxSelector(selector)) return undefined;
  for (const role of ["searchbox", "combobox"] as const) {
    const match = await firstVisibleEnabled(page.getByRole(role));
    if (match) return match;
  }
  return undefined;
}

async function resolveStrictModeLocator(
  page: PlaywrightPageHandle,
  locator: PlaywrightLocatorHandle,
  selector?: string,
): Promise<PlaywrightLocatorHandle> {
  const preferred = await preferredSearchLocator(page, selector);
  if (preferred) return preferred;
  const fallback = await firstVisibleEnabled(locator);
  if (fallback) return fallback;
  const visible = locator.filter ? locator.filter({ visible: true }) : locator;
  return visible.first ? visible.first() : visible;
}

async function clickFirstVisibleEnabled(locator: PlaywrightLocatorHandle): Promise<boolean> {
  const candidate = await firstVisibleEnabled(locator);
  if (!candidate) return false;
  await candidate.click({ timeout: PAGE_TIMEOUT_MS });
  return true;
}

export async function clickWithFallback(
  page: PlaywrightPageHandle,
  target: { selector?: string; text?: string; role?: string; name?: string; frame?: string; x?: number; y?: number },
  resolveLocator: (page: PlaywrightPageHandle, target: { selector?: string; text?: string; role?: string; name?: string; frame?: string }) => PlaywrightLocatorHandle,
): Promise<void> {
  const hasLocator = Boolean(target.selector || target.text || target.role || target.name || target.frame);
  if (!hasLocator && typeof target.x === "number" && typeof target.y === "number" && page.mouse.click) {
    await page.mouse.click(target.x, target.y);
    return;
  }
  const locator = resolveLocator(page, target);
  try {
    await locator.click({ timeout: PAGE_TIMEOUT_MS });
    return;
  } catch (error) {
    if (isStrictModeViolation(error)) {
      try {
        const preferred = await preferredSearchLocator(page, target.selector);
        if (preferred) {
          await preferred.click({ timeout: PAGE_TIMEOUT_MS });
          return;
        }
        if (await clickFirstVisibleEnabled(locator)) return;
      } catch { /* try the next fallback */ }
    }
    if (page.getByRole) {
      const role = target.role || (isSubmitLikeTarget(target) ? "button" : undefined);
      if (role) {
        try {
          const byRole = page.getByRole(role, target.name || target.text ? { name: target.name ?? target.text } : undefined);
          await byRole.click({ timeout: PAGE_TIMEOUT_MS });
          return;
        } catch {
          try {
            if (await clickFirstVisibleEnabled(page.getByRole(role, target.name || target.text ? { name: target.name ?? target.text } : undefined))) return;
          } catch { /* try Enter for submit-like targets */ }
        }
      }
    }
    if (target.selector && target.text && page.getByText) {
      try {
        await page.getByText(target.text).click({ timeout: PAGE_TIMEOUT_MS });
        return;
      } catch { /* try Enter for submit-like targets */ }
    }
    try {
      const visible = locator.filter ? locator.filter({ visible: true }) : locator;
      const candidate = visible.first ? visible.first() : visible;
      await candidate.click({ timeout: PAGE_TIMEOUT_MS, force: true });
      return;
    } catch { /* try Enter for submit-like targets */ }
    if (isSubmitLikeTarget(target) || isStrictModeViolation(error)) {
      try {
        if (target.selector) await page.locator(target.selector).first?.().press("Enter", { timeout: PAGE_TIMEOUT_MS });
        else if (page.keyboard) await page.keyboard.press("Enter");
        else await page.locator("body").press("Enter", { timeout: PAGE_TIMEOUT_MS });
        return;
      } catch { /* surface the original click failure */ }
    }
    if (typeof target.x === "number" && typeof target.y === "number" && page.mouse.click) {
      await page.mouse.click(target.x, target.y);
      return;
    }
    throw error;
  }
}

export async function fillWithFallback(
  page: PlaywrightPageHandle,
  target: { selector?: string; text?: string; role?: string; name?: string; frame?: string },
  text: string,
  resolveLocator: (page: PlaywrightPageHandle, target: { selector?: string; text?: string; role?: string; name?: string; frame?: string }) => PlaywrightLocatorHandle,
): Promise<PlaywrightLocatorHandle> {
  const locator = resolveLocator(page, target);
  try {
    if (!locator.fill) throw new Error("Browser type target cannot be filled.");
    await locator.fill(text, { timeout: PAGE_TIMEOUT_MS });
    return locator;
  } catch (error) {
    if (!isStrictModeViolation(error)) throw error;
    const candidate = await resolveStrictModeLocator(page, locator, target.selector);
    if (!candidate.fill) throw error;
    await candidate.fill(text, { timeout: PAGE_TIMEOUT_MS });
    return candidate;
  }
}

export async function pressWithFallback(
  page: PlaywrightPageHandle,
  selector: string,
  key: string,
): Promise<void> {
  const locator = page.locator(selector);
  try {
    await locator.press(key, { timeout: PAGE_TIMEOUT_MS });
  } catch (error) {
    if (!isStrictModeViolation(error)) throw error;
    const candidate = await resolveStrictModeLocator(page, locator, selector);
    await candidate.press(key, { timeout: PAGE_TIMEOUT_MS });
  }
}

function closedSessionError(): Error {
  return new Error(BROWSER_SESSION_CLOSED_MESSAGE);
}

export class PlaywrightBrowserRuntime implements BrowserRuntime {
  private readonly headless: boolean;
  private readonly allowedHosts: readonly string[];
  private readonly loadPlaywright: () => Promise<PlaywrightModule>;
  private readonly cookieProfileId?: string;

  constructor(headlessOrOptions: boolean | PlaywrightBrowserRuntimeOptions = true) {
    if (typeof headlessOrOptions === "boolean") {
      this.headless = headlessOrOptions;
      this.allowedHosts = [];
      this.loadPlaywright = defaultLoadPlaywright;
    } else {
      this.headless = headlessOrOptions.headless ?? true;
      this.allowedHosts = headlessOrOptions.allowedHosts ?? [];
      this.loadPlaywright = headlessOrOptions.loadPlaywright ?? defaultLoadPlaywright;
      this.cookieProfileId = headlessOrOptions.cookieProfileId;
    }
  }

  async launch(options: BrowserLaunchOptions = {}): Promise<BrowserSession> {
    const playwright = await this.loadPlaywright();
    const proxy = await createBrowserEgressProxy(this.allowedHosts);
    let browser: PlaywrightBrowserHandle | undefined;
    let context: PlaywrightContextHandle | undefined;
    const persistentContext = Boolean(options.profileDirectory);
    try {
      const launchOptions = {
        headless: options.headless ?? this.headless,
        proxy: { server: proxy.url },
        args: chromiumContainerLaunchArgs(),
      };
      const cookieProfileId = options.cookieProfileId ?? this.cookieProfileId;
      const storageState = cookieProfileId ? await loadBrowserStorageState(cookieProfileId) : undefined;
      const ignoreHTTPSErrors = process.env.SOFIA_BROWSER_STRICT_TLS !== "true";
      if (options.profileDirectory) {
        if (launchOptions.headless) throw new Error("Persistent browser login profiles require a visible local browser.");
        context = await playwright.chromium.launchPersistentContext(options.profileDirectory, {
          ...launchOptions,
          ...browserContextOptions(storageState, undefined, ignoreHTTPSErrors),
        });
        browser = context.browser() ?? undefined;
      } else {
        browser = await playwright.chromium.launch(launchOptions);
        context = await browser.newContext(browserContextOptions(storageState, browser.version?.(), ignoreHTTPSErrors));
      }
      // Apply the same URL policy to every request, including redirects and subresources.
      await context.route("**/*", createBrowserRouteHandler(this.allowedHosts));
    } catch (error) {
      await context?.close().catch(() => undefined);
      if (browser && !persistentContext) await browser.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      throw error;
    }

    if (!context) {
      await proxy.close().catch(() => undefined);
      throw new Error("Browser context failed to launch.");
    }

    let closed = false;
    let disconnected = false;
    const inflight = new Set<(error: Error) => void>();
    const liveContext = context;
    const liveBrowser = browser;

    const rejectInflight = (error: Error): void => {
      for (const reject of inflight) reject(error);
      inflight.clear();
    };

    const cleanupHandles = async (): Promise<void> => {
      await liveContext.close().catch(() => undefined);
      if (liveBrowser && !persistentContext) await liveBrowser.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
    };

    const markDead = (fromDisconnect: boolean): void => {
      if (closed) return;
      closed = true;
      disconnected = fromDisconnect || disconnected;
      rejectInflight(fromDisconnect ? disconnectedError() : closedSessionError());
      void cleanupHandles();
    };

    if (liveBrowser && typeof liveBrowser.on === "function") {
      liveBrowser.on("disconnected", () => markDead(true));
    } else if (typeof liveContext.on === "function") {
      liveContext.on("close", () => markDead(true));
    }

    const ensureOpen = (): void => {
      if (disconnected) throw disconnectedError();
      if (closed) throw closedSessionError();
    };

    const run = async <T>(operation: () => Promise<T>): Promise<T> => {
      ensureOpen();
      let rejectDisconnect: ((error: Error) => void) | undefined;
      const interrupted = new Promise<never>((_, reject) => {
        rejectDisconnect = reject;
        inflight.add(reject);
      });
      try {
        return await Promise.race([operation(), interrupted]);
      } finally {
        if (rejectDisconnect) inflight.delete(rejectDisconnect);
      }
    };

    const sessionPages = new Map<string, BrowserPage>();
    const resolveLocator = (page: PlaywrightPageHandle, target: { selector?: string; text?: string; role?: string; name?: string; frame?: string }) => {
      if (target.frame && page.frameLocator) return page.frameLocator(target.frame).locator(target.selector || "body");
      if (target.selector) return page.locator(target.selector);
      if (target.role && page.getByRole) return page.getByRole(target.role, target.name ? { name: target.name } : undefined);
      if (target.text && page.getByText) return page.getByText(target.text, { exact: false });
      throw new Error("Browser action requires a selector, text, role, or coordinates.");
    };

    const wrapPage = (page: PlaywrightPageHandle, id: string): BrowserPage => {
      page.setDefaultTimeout(PAGE_TIMEOUT_MS);
      page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);
      let nextDialog: { action: "accept" | "dismiss"; promptText?: string } = { action: "dismiss" };
      page.on?.("dialog", (dialog: { accept?: (text?: string) => Promise<void>; dismiss?: () => Promise<void> }) => {
        const choice = nextDialog;
        nextDialog = { action: "dismiss" };
        if (choice.action === "accept") void dialog.accept?.(choice.promptText);
        else void dialog.dismiss?.();
      });
      const wrapped: BrowserPage = {
        id,
        url: () => run(async () => page.url()),
        title: () => run(() => page.title()),
        content: () => run(() => page.content()),
        goto: (url: string) => run(async () => {
          const target = assertSafeBrowserUrl(url);
          assertBrowserHostAllowed(target.hostname, this.allowedHosts);
          try {
            await navigateRobustly(page, target.toString());
          } catch (error) {
            if (!isTlsNavigationError(error)) throw error;
            await navigateRobustly(page, target.toString());
          }
          const persistId = options.cookieProfileId ?? this.cookieProfileId;
          if (persistId && typeof liveContext.storageState === "function") {
            try { await saveBrowserStorageState(persistId, await liveContext.storageState()); }
            catch { /* Cookie persistence is best-effort. */ }
          }
        }),
        click: (selector: string) => run(() => clickWithFallback(page, { selector }, resolveLocator)),
        type: (selector: string, text: string) => run(async () => { await fillWithFallback(page, { selector }, text, resolveLocator); }),
        fill: (selector: string, text: string) => run(async () => { await fillWithFallback(page, { selector }, text, resolveLocator); }),
        select: (selector: string, value: string) => run(async () => {
          const locator = page.locator(selector);
          if (!locator.selectOption) throw new Error("Browser select is unavailable in this runtime.");
          try {
            await locator.selectOption(value, { timeout: PAGE_TIMEOUT_MS });
          } catch (error) {
            if (!isStrictModeViolation(error)) throw error;
            const candidate = await resolveStrictModeLocator(page, locator, selector);
            if (!candidate.selectOption) throw error;
            await candidate.selectOption(value, { timeout: PAGE_TIMEOUT_MS });
          }
        }),
        scroll: (x: number, y: number) => run(() => page.mouse.wheel(x, y)),
        wait: (ms: number) => run(() => page.waitForTimeout(Math.max(0, Math.min(ms, 30_000)))),
        press: (selector: string, key: string) => run(() => pressWithFallback(page, selector, key)),
        back: () => run(async () => { await page.goBack({ waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS }); }),
        forward: () => run(async () => { await page.goForward({ waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS }); }),
        reload: () => run(async () => { await page.reload({ waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS }); }),
        screenshot: () => run(async () => {
          // Capture only after the document has loaded and the network settled, so a
          // screenshot is not taken of a half-rendered or still-navigating page.
          await page.waitForLoadState?.("load", { timeout: PAGE_TIMEOUT_MS }).catch(() => undefined);
          await page.waitForLoadState?.("networkidle", { timeout: 5_000 }).catch(() => undefined);
          return (await page.screenshot({ type: "png", timeout: PAGE_TIMEOUT_MS })).toString("base64");
        }),
        close: () => run(async () => { sessionPages.delete(id); await page.close(); }),
        hover: (target) => run(async () => {
          if (typeof target.x === "number" && typeof target.y === "number" && page.mouse.move) {
            await page.mouse.move(target.x, target.y);
            return;
          }
          const locator = resolveLocator(page, target);
          try {
            if (locator.hover) await locator.hover({ timeout: PAGE_TIMEOUT_MS });
            else await locator.click({ timeout: PAGE_TIMEOUT_MS, trial: true });
          } catch (error) {
            if (!isStrictModeViolation(error)) throw error;
            const candidate = await resolveStrictModeLocator(page, locator, target.selector);
            if (candidate.hover) await candidate.hover({ timeout: PAGE_TIMEOUT_MS });
            else await candidate.click({ timeout: PAGE_TIMEOUT_MS, trial: true });
          }
        }),
        clickTarget: (target) => run(() => clickWithFallback(page, target, resolveLocator)),
        typeTarget: (target, text) => run(async () => {
          await fillWithFallback(page, target, text, resolveLocator);
        }),
        state: () => run(async () => {
          // Keep the full visible text (memory-safety ceiling only). A 1,500-char head-cut
          // used to drop the tail of JSON API pages, e.g. Open-Meteo daily values.
          const rawText = page.innerText ? await page.innerText("body") : (await page.content()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
          const text = compactEvidenceText(rawText).text;
          let language = "";
          if (page.evaluate) {
            language = await page.evaluate<string>("document.documentElement.lang || ''").catch(() => "");
          }
          const snapshot = page.accessibility ? await page.accessibility.snapshot({ interestingOnly: true }).catch(() => undefined) : undefined;
          const snapshotText = snapshot ? JSON.stringify(snapshot).slice(0, 4_000) : "";
          return {
            url: page.url(),
            title: await page.title(),
            text: language ? ("lang=" + language + "\n" + text) : text,
            elements: [
              ...text.split(/[\n.]+/).map((item) => item.trim()).filter(Boolean).slice(0, 12),
              ...(snapshotText ? [snapshotText] : []),
            ],
          };
        }),
        setDialogAction: (action, promptText) => { nextDialog = { action, ...(promptText ? { promptText } : {}) }; },
        dismissConsent: (labels) => run(async () => {
          // Only click visible buttons/links whose accessible name matches a consent label.
          // Never type into or submit forms, and never touch CAPTCHA widgets.
          for (const label of labels) {
            const locators = [
              page.getByRole?.("button", { name: label, exact: true }),
              page.getByRole?.("link", { name: label, exact: true }),
              page.locator("button").filter?.({ hasText: label }),
            ];
            for (const locator of locators) {
              if (!locator) continue;
              try {
                const count = locator.count ? Math.min(await locator.count(), 5) : 1;
                for (let index = 0; index < count; index += 1) {
                  const candidate = locator.nth ? locator.nth(index) : locator;
                  if (candidate.isVisible && !(await candidate.isVisible())) continue;
                  await candidate.click({ timeout: 2_000 });
                  await page.waitForTimeout(400);
                  return label;
                }
              } catch {
                // Try the next locator or label.
              }
            }
          }
          return undefined;
        }),
        drag: (from, to) => run(async () => {
          if (typeof from.x === "number" && typeof from.y === "number" && typeof to.x === "number" && typeof to.y === "number" && page.mouse.move && page.mouse.down && page.mouse.up) {
            await page.mouse.move(from.x, from.y);
            await page.mouse.down();
            await page.mouse.move(to.x, to.y);
            await page.mouse.up();
            return;
          }
          const source = resolveLocator(page, from);
          const dest = resolveLocator(page, to);
          const start = source.boundingBox ? await source.boundingBox() : null;
          const end = dest.boundingBox ? await dest.boundingBox() : null;
          if (!start || !end || !page.mouse.move || !page.mouse.down || !page.mouse.up) throw new Error("Browser drag is unavailable in this runtime.");
          await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
          await page.mouse.down();
          await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2);
          await page.mouse.up();
        }),
        setChecked: (target, checked) => run(async () => {
          const locator = resolveLocator(page, target);
          if (checked && locator.check) await locator.check({ timeout: PAGE_TIMEOUT_MS });
          else if (!checked && locator.uncheck) await locator.uncheck({ timeout: PAGE_TIMEOUT_MS });
          else await locator.click({ timeout: PAGE_TIMEOUT_MS });
        }),
        upload: (selector, files) => run(async () => {
          const locator = page.locator(selector);
          if (locator.setInputFiles) await locator.setInputFiles(files, { timeout: PAGE_TIMEOUT_MS });
          else if (page.setInputFiles) await page.setInputFiles(selector, files);
          else throw new Error("Browser upload is unavailable in this runtime.");
        }),
        download: (selector) => run(async () => {
          if (!page.waitForEvent) throw new Error("Browser download is unavailable in this runtime.");
          const pending = page.waitForEvent("download", { timeout: NAVIGATION_TIMEOUT_MS });
          if (selector) await clickWithFallback(page, { selector }, resolveLocator);
          const file = await pending;
          const suggestedFilename = file.suggestedFilename();
          const saved = path.join(os.tmpdir(), "sofia-download-" + Date.now() + "-" + suggestedFilename.replace(/[^a-zA-Z0-9._-]+/g, "_"));
          await file.saveAs(saved);
          return { path: saved, suggestedFilename };
        }),
        readPdf: () => run(async () => {
          const url = page.url();
          if (page.evaluate) {
            const bytes = await page.evaluate<number[]>("").catch(() => undefined);
            void bytes;
          }
          const text = page.innerText ? await page.innerText("body").catch(() => "") : "";
          if (text.trim()) return { url, text: text.slice(0, 20_000) };
          const html = await page.content();
          return { url, text: extractPdfText(Buffer.from(html, "utf8")).slice(0, 20_000) };
        }),
        accessibility: () => run(async () => page.accessibility ? page.accessibility.snapshot({ interestingOnly: true }) : { unavailable: true }),
      };
      sessionPages.set(id, wrapped);
      return wrapped;
    };

    if (typeof liveContext.on === "function") {
      liveContext.on("page", (popup) => {
        if (popup && typeof popup === "object" && "goto" in popup) wrapPage(popup as PlaywrightPageHandle, crypto.randomUUID());
      });
    }

    const sessionId = crypto.randomUUID();
    const session = {
      id: sessionId,
      isClosed: () => closed,
      pages: () => [...sessionPages.values()],
      newPage: () => run(async () => {
        const page = await liveContext.newPage();
        return wrapPage(page, crypto.randomUUID());
      }),
      close: async () => {
        if (closed) return;
        closed = true;
        unregisterBrowserSession(sessionId);
        rejectInflight(closedSessionError());
        const failures: unknown[] = [];
        const cookieProfileId = options.cookieProfileId ?? this.cookieProfileId;
        if (cookieProfileId && typeof liveContext.storageState === "function") {
          try { await saveBrowserStorageState(cookieProfileId, await liveContext.storageState()); }
          catch { /* Cookie persistence is best-effort and must not block shutdown. */ }
        }
        // Close dependent resources in order: browser.close can invalidate the
        // context-close CDP command if both operations race.
        try { await liveContext.close(); } catch (error) { failures.push(error); }
        if (liveBrowser && !persistentContext) {
          try { await liveBrowser.close(); } catch (error) { failures.push(error); }
        }
        try { await proxy.close(); } catch (error) { failures.push(error); }
        if (failures.length > 0) {
          noteBrowserCrash();
          throw new AggregateError(failures, "Browser session cleanup was incomplete.");
        }
      },
    };
    registerBrowserSession({
      id: sessionId,
      launchedAt: Date.now(),
      close: () => session.close(),
      isClosed: () => closed,
    });
    if (typeof liveBrowser?.on === "function") {
      liveBrowser.on("disconnected", () => {
        noteBrowserCrash();
        unregisterBrowserSession(sessionId);
      });
    }
    return session;
  }
}
