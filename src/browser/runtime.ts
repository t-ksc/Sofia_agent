import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { connect as connectTcp, isIP, type Socket } from "node:net";
import { lookup } from "node:dns/promises";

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
}

export interface BrowserRuntime {
  launch(options?: BrowserLaunchOptions): Promise<BrowserSession>;
}

export interface PlaywrightBrowserRuntimeOptions {
  headless?: boolean;
  allowedHosts?: readonly string[];
  loadPlaywright?: () => Promise<PlaywrightModule>;
}

export interface PlaywrightModule {
  chromium: {
    launch(options: Record<string, unknown>): Promise<PlaywrightBrowserHandle>;
    launchPersistentContext(directory: string, options: Record<string, unknown>): Promise<PlaywrightContextHandle>;
  };
}

export interface PlaywrightBrowserHandle {
  on?(event: "disconnected", listener: () => void): void;
  newContext(): Promise<PlaywrightContextHandle>;
  close(): Promise<void>;
  isConnected?(): boolean;
}

export interface PlaywrightContextHandle {
  browser(): PlaywrightBrowserHandle | null;
  newPage(): Promise<PlaywrightPageHandle>;
  route(pattern: string, handler: (route: PlaywrightRouteHandle) => Promise<void>): Promise<void>;
  close(): Promise<void>;
  on?(event: "close" | "page", listener: ((page?: PlaywrightPageHandle) => void) | (() => void)): void;
}

export interface PlaywrightPageHandle {
  setDefaultTimeout(timeout: number): void;
  setDefaultNavigationTimeout(timeout: number): void;
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  locator(selector: string): {
    click(options?: Record<string, unknown>): Promise<void>;
    fill(text: string, options?: Record<string, unknown>): Promise<void>;
    selectOption(value: string, options?: Record<string, unknown>): Promise<unknown>;
    press(key: string, options?: Record<string, unknown>): Promise<void>;
    hover?(options?: Record<string, unknown>): Promise<void>;
  };
  getByText?(text: string, options?: Record<string, unknown>): { click(options?: Record<string, unknown>): Promise<void>; fill?(text: string, options?: Record<string, unknown>): Promise<void>; hover?(options?: Record<string, unknown>): Promise<void> };
  getByRole?(role: string, options?: Record<string, unknown>): { click(options?: Record<string, unknown>): Promise<void>; fill?(text: string, options?: Record<string, unknown>): Promise<void>; hover?(options?: Record<string, unknown>): Promise<void> };
  frameLocator?(selector: string): { locator(selector: string): { click(options?: Record<string, unknown>): Promise<void>; fill(text: string, options?: Record<string, unknown>): Promise<void>; hover?(options?: Record<string, unknown>): Promise<void> } };
  mouse: { wheel(x: number, y: number): Promise<void>; click?(x: number, y: number): Promise<void>; move?(x: number, y: number): Promise<void> };
  on?(event: "dialog" | "popup", listener: (payload: any) => void): void;
  innerText?(selector?: string): Promise<string>;
  waitForTimeout(ms: number): Promise<void>;
  goBack(options?: Record<string, unknown>): Promise<unknown>;
  goForward(options?: Record<string, unknown>): Promise<unknown>;
  reload(options?: Record<string, unknown>): Promise<unknown>;
  screenshot(options?: Record<string, unknown>): Promise<Buffer>;
  close(): Promise<void>;
}

export interface PlaywrightRouteHandle {
  request(): { url(): string };
  continue(): Promise<void>;
  abort(reason?: string): Promise<void>;
}

const PAGE_TIMEOUT_MS = 15_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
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
  return host.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
}

/**
 * Empty allowlists keep the previous public-web behavior. A non-empty list
 * matches an exact hostname or any subdomain of that hostname. IP literals
 * match exactly so an allowlisted address cannot be widened by suffix rules.
 */
export function isBrowserHostAllowed(host: string, allowedHosts: readonly string[] = []): boolean {
  if (allowedHosts.length === 0) return true;
  const normalizedHost = normalizeBrowserHost(host);
  if (!normalizedHost) return false;
  return allowedHosts.some((allowed) => {
    const normalizedAllowed = normalizeBrowserHost(allowed.trim());
    if (!normalizedAllowed) return false;
    if (normalizedHost === normalizedAllowed) return true;
    if (isIP(normalizedAllowed) !== 0 || isIP(normalizedHost) !== 0) return false;
    return normalizedHost.endsWith("." + normalizedAllowed);
  });
}

export function assertBrowserHostAllowed(host: string, allowedHosts: readonly string[] = []): void {
  if (!isBrowserHostAllowed(host, allowedHosts)) {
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
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
        });
        upstream.setTimeout(15_000, () => upstream.destroy(new Error("Browser upstream request timed out.")));
        upstream.once("socket", (socket) => {
          const upstreamSocket = socket as Socket;
          upstreamSockets.add(upstreamSocket);
          upstreamSocket.once("close", () => upstreamSockets.delete(upstreamSocket));
        });
        upstream.once("error", (error) => sendProxyError(response, 502, String(error)));
        request.pipe(upstream);
      } catch (error) {
        sendProxyError(response, 403, error instanceof Error ? error.message : "Browser egress request blocked.");
      }
    })();
  });

  server.on("connection", (rawSocket) => {
    const socket = rawSocket as Socket;
    clientSockets.add(socket);
    socket.once("close", () => clientSockets.delete(socket));
  });

  server.on("connect", (request: IncomingMessage, rawSocket, head: Buffer) => {
    const client = rawSocket as Socket;
    void (async () => {
      try {
        const target = assertSafeBrowserUrl("https://" + (request.url ?? "") + "/");
        if ((target.port ? Number(target.port) : 443) !== 443) throw new Error("Only standard HTTPS port 443 is allowed.");
        assertBrowserHostAllowed(target.hostname, allowedHosts);
        const address = await resolvePublicHostAddress(target.hostname);
        if (closed || client.destroyed) return;
        const upstream = connectTcp({ host: address, family: isIP(address), port: 443 });
        upstreamSockets.add(upstream);
        upstream.once("close", () => upstreamSockets.delete(upstream));
        let connected = false;
        upstream.once("error", () => {
          if (!connected) sendSocketError(client, 502);
          else client.destroy();
        });
        upstream.once("connect", () => {
          connected = true;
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

function closedSessionError(): Error {
  return new Error(BROWSER_SESSION_CLOSED_MESSAGE);
}

export class PlaywrightBrowserRuntime implements BrowserRuntime {
  private readonly headless: boolean;
  private readonly allowedHosts: readonly string[];
  private readonly loadPlaywright: () => Promise<PlaywrightModule>;

  constructor(headlessOrOptions: boolean | PlaywrightBrowserRuntimeOptions = true) {
    if (typeof headlessOrOptions === "boolean") {
      this.headless = headlessOrOptions;
      this.allowedHosts = [];
      this.loadPlaywright = defaultLoadPlaywright;
    } else {
      this.headless = headlessOrOptions.headless ?? true;
      this.allowedHosts = headlessOrOptions.allowedHosts ?? [];
      this.loadPlaywright = headlessOrOptions.loadPlaywright ?? defaultLoadPlaywright;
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
      if (options.profileDirectory) {
        if (launchOptions.headless) throw new Error("Persistent browser login profiles require a visible local browser.");
        context = await playwright.chromium.launchPersistentContext(options.profileDirectory, launchOptions);
        browser = context.browser() ?? undefined;
      } else {
        browser = await playwright.chromium.launch(launchOptions);
        context = await browser.newContext();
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
          await page.goto(target.toString(), { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
        }),
        click: (selector: string) => run(() => page.locator(selector).click({ timeout: PAGE_TIMEOUT_MS })),
        type: (selector: string, text: string) => run(() => page.locator(selector).fill(text, { timeout: PAGE_TIMEOUT_MS })),
        fill: (selector: string, text: string) => run(() => page.locator(selector).fill(text, { timeout: PAGE_TIMEOUT_MS })),
        select: (selector: string, value: string) => run(async () => { await page.locator(selector).selectOption(value, { timeout: PAGE_TIMEOUT_MS }); }),
        scroll: (x: number, y: number) => run(() => page.mouse.wheel(x, y)),
        wait: (ms: number) => run(() => page.waitForTimeout(Math.max(0, Math.min(ms, 30_000)))),
        press: (selector: string, key: string) => run(() => page.locator(selector).press(key, { timeout: PAGE_TIMEOUT_MS })),
        back: () => run(async () => { await page.goBack({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS }); }),
        forward: () => run(async () => { await page.goForward({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS }); }),
        reload: () => run(async () => { await page.reload({ waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS }); }),
        screenshot: () => run(async () => (await page.screenshot({ type: "png", timeout: PAGE_TIMEOUT_MS })).toString("base64")),
        close: () => run(async () => { sessionPages.delete(id); await page.close(); }),
        hover: (target) => run(async () => {
          if (typeof target.x === "number" && typeof target.y === "number" && page.mouse.move) {
            await page.mouse.move(target.x, target.y);
            return;
          }
          const locator = resolveLocator(page, target);
          if (locator.hover) await locator.hover({ timeout: PAGE_TIMEOUT_MS });
          else await locator.click({ timeout: PAGE_TIMEOUT_MS, trial: true });
        }),
        clickTarget: (target) => run(async () => {
          if (typeof target.x === "number" && typeof target.y === "number" && page.mouse.click) {
            await page.mouse.click(target.x, target.y);
            return;
          }
          try {
            await resolveLocator(page, target).click({ timeout: PAGE_TIMEOUT_MS });
          } catch (error) {
            if (target.selector && target.text && page.getByText) {
              await page.getByText(target.text).click({ timeout: PAGE_TIMEOUT_MS });
              return;
            }
            throw error;
          }
        }),
        typeTarget: (target, text) => run(async () => {
          const locator = resolveLocator(page, target);
          if (!locator.fill) throw new Error("Browser type target cannot be filled.");
          await locator.fill(text, { timeout: PAGE_TIMEOUT_MS });
        }),
        state: () => run(async () => {
          const text = page.innerText ? (await page.innerText("body")).slice(0, 1_500) : (await page.content()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 1_500);
          return {
            url: page.url(),
            title: await page.title(),
            text,
            elements: text.split(/[\n.]+/).map((item) => item.trim()).filter(Boolean).slice(0, 12),
          };
        }),
        setDialogAction: (action, promptText) => { nextDialog = { action, ...(promptText ? { promptText } : {}) }; },
      };
      sessionPages.set(id, wrapped);
      return wrapped;
    };

    if (typeof liveContext.on === "function") {
      liveContext.on("page", (popup) => {
        if (popup && typeof popup === "object" && "goto" in popup) wrapPage(popup as PlaywrightPageHandle, crypto.randomUUID());
      });
    }

    return {
      id: crypto.randomUUID(),
      isClosed: () => closed,
      pages: () => [...sessionPages.values()],
      newPage: () => run(async () => {
        const page = await liveContext.newPage();
        return wrapPage(page, crypto.randomUUID());
      }),
      close: async () => {
        if (closed) return;
        closed = true;
        rejectInflight(closedSessionError());
        const failures: unknown[] = [];
        // Close dependent resources in order: browser.close can invalidate the
        // context-close CDP command if both operations race.
        try { await liveContext.close(); } catch (error) { failures.push(error); }
        if (liveBrowser && !persistentContext) {
          try { await liveBrowser.close(); } catch (error) { failures.push(error); }
        }
        try { await proxy.close(); } catch (error) { failures.push(error); }
        if (failures.length > 0) {
          throw new AggregateError(failures, "Browser session cleanup was incomplete.");
        }
      },
    };
  }
}
