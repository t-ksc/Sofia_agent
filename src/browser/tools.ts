import type { SofiaTool, ToolContext } from "../tools/types.js";
import type { BrowserRuntime, BrowserSession } from "./runtime.js";
import { BROWSER_SESSION_CLOSED_MESSAGE } from "./runtime.js";
import type { BrowserProfileSessionManager } from "./profile-sessions.js";
import {
  BROWSER_PAGE_ID_PROPERTIES,
  BROWSER_SELECTOR_PROPERTIES,
  BROWSER_URL_PROPERTIES,
} from "./tool-input.js";
import { CONSENT_BUTTON_TEXTS, COOKIE_BANNER_BUTTON_TEXTS, detectBlockedPage, looksLikeCookieBanner } from "./challenge.js";
import { compactEvidenceText } from "../brain/evidence-compact.js";
import { isBlankPng } from "./png-blank.js";
import { CredentialVault } from "../security/vault.js";
import { rememberOwnerSecret, takeOwnerSecret, waitForOwnerText } from "../integrations/messaging/owner-reply.js";

export interface BrowserToolOptions { profileSessions?: BrowserProfileSessionManager; ownerId?: string; allowLogin?: boolean; }

const NAVIGATION_TOOL_TIMEOUT_MS = 120_000;

function createMutex() {
  let tail: Promise<void> = Promise.resolve();
  return async function withLock<T>(operation: () => Promise<T>): Promise<T> {
    let release: () => void = () => undefined;
    const previous = tail;
    tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  };
}

async function withTimeout<T>(operation: Promise<T>, timeoutMs: number, label: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error(label + " aborted.");
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label + " timed out after " + timeoutMs + "ms.")), timeoutMs);
        if (signal) {
          onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error(label + " aborted."));
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function createBrowserTools(runtime: BrowserRuntime, registerCleanup?: (cleanup: () => Promise<void>) => void, options: BrowserToolOptions = {}): SofiaTool[] {
  let session: BrowserSession | undefined;
  let activeProfileId: string | undefined;
  let activePageId: string | undefined;
  const pages = new Map<string, Awaited<ReturnType<BrowserSession["newPage"]>>>();
  const withLock = createMutex();

  const sessionClosed = (): boolean => Boolean(session?.isClosed?.());

  const dropDeadSession = (): void => {
    if (!sessionClosed()) return;
    session = undefined;
    activeProfileId = undefined;
    activePageId = undefined;
    pages.clear();
  };

  const disposeUnlocked = async (): Promise<void> => {
    const closing = session;
    const managedProfileSession = activeProfileId !== undefined;
    session = undefined;
    activeProfileId = undefined;
    activePageId = undefined;
    pages.clear();
    if (closing && !managedProfileSession) await closing.close();
  };

  const dispose = async (): Promise<void> => withLock(disposeUnlocked);
  registerCleanup?.(dispose);

  const requireSession = (): BrowserSession => {
    dropDeadSession();
    if (!session) throw new Error(BROWSER_SESSION_CLOSED_MESSAGE);
    return session;
  };

  const syncSessionPages = (): void => {
    for (const extra of session?.pages?.() ?? []) pages.set(extra.id, extra);
  };

  const rememberPage = (id: string): void => {
    activePageId = id;
  };

  const page = (id: string) => {
    requireSession();
    syncSessionPages();
    const value = pages.get(id);
    if (!value) throw new Error("Unknown browser page: " + id);
    rememberPage(id);
    return value;
  };

  const ensureSessionUnlocked = async (): Promise<BrowserSession> => {
    dropDeadSession();
    if (session && activeProfileId) await disposeUnlocked();
    session ??= await runtime.launch();
    const current = session;
    if (!current) throw new Error("Browser session failed to launch.");
    return current;
  };

  const createPageUnlocked = async (): Promise<Awaited<ReturnType<BrowserSession["newPage"]>>> => {
    const current = session ?? await ensureSessionUnlocked();
    const value = await current.newPage();
    pages.set(value.id, value);
    rememberPage(value.id);
    return value;
  };

  const pageState = async (target: ReturnType<typeof page>) => {
    if (target.state) return target.state();
    return { url: await target.url(), title: await target.title(), text: "", elements: [] as string[] };
  };

  const settlePage = async (target: ReturnType<typeof page>) => {
    const snapshot = async () => {
      const state = await pageState(target);
      const content = compactEvidenceText(state.text || await target.content()).text;
      return { url: state.url || await target.url(), title: state.title || await target.title(), content, text: state.text };
    };
    let current = await snapshot();
    let block = detectBlockedPage(current);
    // Cookie/privacy notices on ordinary sites (not only Google consent walls) hide the
    // page content. Dismiss them by clicking a visible accept/close button.
    if (!(block.blocked && block.kind !== "consent") && target.dismissConsent && looksLikeCookieBanner(current.title + "\n" + current.content)) {
      const clicked = await target.dismissConsent(COOKIE_BANNER_BUTTON_TEXTS).catch(() => undefined);
      if (clicked) {
        current = await snapshot();
        block = detectBlockedPage(current);
      }
    }
    if (block.blocked && block.kind === "consent") {
      for (const label of CONSENT_BUTTON_TEXTS) {
        try {
          if (target.clickTarget) await target.clickTarget({ text: label });
          else await target.click("text=" + label);
          break;
        } catch {
          // Try the next consent label; never interact with CAPTCHA widgets.
        }
      }
      current = await snapshot();
      block = detectBlockedPage(current);
    }
    return { ...current, block };
  };

  const pageEvidence = async (target: ReturnType<typeof page>) => {
    const settled = await settlePage(target);
    return {
      pageId: target.id,
      url: settled.url,
      title: settled.title,
      content: settled.block.blocked ? "" : settled.content,
      ...(settled.block.blocked
        ? { blocked_by_site: true, blockKind: settled.block.kind, blockReason: settled.block.reason }
        : {}),
    };
  };

  const actionTarget = (input: Record<string, unknown>) => ({
    ...(typeof input.selector === "string" && input.selector.trim()
      ? { selector: input.selector }
      : typeof input.ref === "string" && input.ref.trim()
        ? { selector: input.ref }
        : {}),
    ...(typeof input.textTarget === "string" && input.textTarget.trim() ? { text: input.textTarget } : {}),
    ...(typeof input.role === "string" && input.role.trim() ? { role: input.role } : {}),
    ...(typeof input.name === "string" && input.name.trim() ? { name: input.name } : {}),
    ...(typeof input.frame === "string" && input.frame.trim() ? { frame: input.frame } : {}),
    ...(typeof input.x === "number" ? { x: input.x } : {}),
    ...(typeof input.y === "number" ? { y: input.y } : {}),
  });

  const readPageId = (input: Record<string, unknown>, tool: string, required: boolean): string | undefined => {
    const pageId = input.pageId ?? input.page_id;
    if (pageId === undefined || pageId === "") {
      if (required) throw new Error(tool + " requires pageId or page_id");
      return undefined;
    }
    if (typeof pageId !== "string" || !pageId) throw new Error(tool + " requires pageId or page_id");
    return pageId;
  };

  const isUnusablePageId = (pageId: string): boolean =>
    /(?:\{\{\s*)?\$?\{?steps\.[A-Za-z0-9_-]+\.[A-Za-z0-9_.-]+/.test(pageId);

  const resolvePage = async (input: Record<string, unknown>, tool: string, options: { createIfMissing?: boolean } = {}) => {
    dropDeadSession();
    const requested = readPageId(input, tool, false);
    if (requested && !isUnusablePageId(requested)) {
      try {
        return page(requested);
      } catch (error) {
        if (!(error instanceof Error) || !/Unknown browser page/.test(error.message)) throw error;
      }
    }
    if (session) {
      syncSessionPages();
      if (activePageId && pages.has(activePageId)) return page(activePageId);
      const latest = [...pages.keys()].at(-1);
      if (latest) return page(latest);
    }
    if (options.createIfMissing === false) throw new Error(tool + " requires an open browser page");
    return withLock(async () => {
      dropDeadSession();
      if (session) {
        syncSessionPages();
        if (activePageId && pages.has(activePageId)) return page(activePageId);
        const latest = [...pages.keys()].at(-1);
        if (latest) return page(latest);
      }
      return createPageUnlocked();
    });
  };

  const wantsSubmit = (input: Record<string, unknown>): boolean =>
    input.pressEnter === true || input.submit === true || input.enter === true;

  const submitAfterFill = async (targetPage: ReturnType<typeof page>, input: Record<string, unknown>): Promise<void> => {
    if (!wantsSubmit(input)) return;
    const selector = readSelector(input, "browser.type", false) ?? "body";
    await targetPage.press(selector, "Enter");
  };

  const readSelector = (input: Record<string, unknown>, tool: string, required: boolean): string | undefined => {
    const selector = typeof input.selector === "string" && input.selector.trim()
      ? input.selector
      : typeof input.ref === "string" && input.ref.trim()
        ? input.ref
        : undefined;
    if (!selector) {
      if (required) throw new Error(tool + " requires a non-empty selector or ref");
      return undefined;
    }
    return selector;
  };

  const readUrl = (input: Record<string, unknown>, tool: string, required: boolean): string | undefined => {
    const url = [input.url, input.href, input.link].find((value) => typeof value === "string" && value.trim());
    if (typeof url !== "string" || !url.trim()) {
      if (required) throw new Error(tool + " requires a url, href, or link");
      return undefined;
    }
    return url;
  };

  const executePageTool = async <T>(
    tool: string,
    context: ToolContext,
    operation: () => Promise<T>,
  ): Promise<T> => {
    // Do not impose a fixed wall-clock limit on interactive page operations.
    // Browser actions may legitimately wait for user-driven or slow SPA updates.
    // Cancellation remains available through the run's AbortSignal; navigation
    // retains its dedicated navigation timeout at the call site.
    if (context.signal?.aborted) {
      throw context.signal.reason instanceof Error ? context.signal.reason : new Error(tool + " aborted.");
    }
    return operation();
  };

  const tools: SofiaTool[] = [
    {
      name: "browser.open",
      description: "Launch an isolated browser page and return pageId. Optionally navigate to url/href/link, or use this user's saved profileId. Later page tools may omit pageId and reuse this page.",
      inputSchema: { type: "object", properties: { profileId: { type: "string" }, ...BROWSER_URL_PROPERTIES }, additionalProperties: false },
      async execute(input, context) {
        return withTimeout(withLock(async () => {
          dropDeadSession();
          if (typeof input.profileId === "string") {
            if (!options.profileSessions || !options.ownerId) throw new Error("Saved browser profiles are unavailable on this host.");
            if (session && activeProfileId !== input.profileId) await disposeUnlocked();
            if (!session) {
              session = await options.profileSessions.acquire(options.ownerId, input.profileId);
              activeProfileId = input.profileId;
            }
          } else {
            if (session && activeProfileId) await disposeUnlocked();
            session ??= await runtime.launch();
          }
          const current = session;
          if (!current) throw new Error("Browser session failed to launch.");
          const value = await current.newPage();
          pages.set(value.id, value);
          rememberPage(value.id);
          const target = readUrl(input, "browser.open", false);
          if (target) await value.goto(target);
          return pageEvidence(value);
        }), NAVIGATION_TOOL_TIMEOUT_MS, "browser.open", context.signal);
      },
    },
    {
      name: "browser.goto",
      description: "Navigate a browser page. pageId/page_id is optional and defaults to the active page; a page is created if none exists. Returns pageId, url, and title.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_URL_PROPERTIES }, required: ["url"], additionalProperties: false },
      async execute(input, context) {
        return withTimeout((async () => {
          const target = readUrl(input, "browser.goto", true)!;
          const p = await resolvePage(input, "browser.goto");
          await p.goto(target);
          return pageEvidence(p);
        })(), NAVIGATION_TOOL_TIMEOUT_MS, "browser.goto", context.signal);
      },
    },
    {
      name: "browser.navigate",
      description: "Compatibility alias for browser.goto: navigate a browser page. pageId/page_id is optional and defaults to the active page. Returns pageId.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_URL_PROPERTIES }, required: ["url"], additionalProperties: false },
      async execute(input, context) {
        return withTimeout((async () => {
          const target = readUrl(input, "browser.navigate", true)!;
          const p = await resolvePage(input, "browser.navigate");
          await p.goto(target);
          return pageEvidence(p);
        })(), NAVIGATION_TOOL_TIMEOUT_MS, "browser.navigate", context.signal);
      },
    },
    {
      name: "browser.click",
      description: "Click a page selector, visible text, role, iframe target, or screenshot coordinates. pageId/page_id is optional and defaults to the active page. On a strict-mode match, the first visible enabled element is used.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_SELECTOR_PROPERTIES, textTarget: { type: "string" }, role: { type: "string" }, name: { type: "string" }, frame: { type: "string" }, x: { type: "number" }, y: { type: "number" } }, additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.click", context, async () => {
          const targetPage = await resolvePage(input, "browser.click");
          const target = actionTarget(input);
          if (targetPage.clickTarget) await targetPage.clickTarget(target);
          else {
            const selector = readSelector(input, "browser.click", true)!;
            await targetPage.click(selector);
          }
          return { ok: true, pageId: targetPage.id, ...(await pageEvidence(targetPage)), pages: [...pages.keys()] };
        });
      },
    },
    {
      name: "browser.type",
      description: "Fill a page input. pageId/page_id is optional and defaults to the active page. Set pressEnter or submit to true to press Enter after typing, which submits search boxes.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_SELECTOR_PROPERTIES, text: { type: "string" }, textTarget: { type: "string" }, role: { type: "string" }, name: { type: "string" }, frame: { type: "string" }, pressEnter: { type: "boolean" }, submit: { type: "boolean" } }, required: ["text"], additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.type", context, async () => {
          if (typeof input.text !== "string") throw new Error("browser.type requires text");
          const targetPage = await resolvePage(input, "browser.type");
          const target = actionTarget(input);
          if (targetPage.typeTarget && (target.selector || target.text || target.role || target.frame)) await targetPage.typeTarget(target, input.text);
          else {
            const selector = readSelector(input, "browser.type", false) ?? "textarea[name='q'], input[name='q'], input[type='search'], input[name='search'], input[type='text']";
            await targetPage.type(selector, input.text);
          }
          await submitAfterFill(targetPage, input);
          return { ok: true, pageId: targetPage.id, ...(await pageEvidence(targetPage)) };
        });
      },
    },
    {
      name: "browser.fill",
      description: "Fill a form field on the current browser page. pageId/page_id is optional. Set pressEnter or submit to true to press Enter after filling.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_SELECTOR_PROPERTIES, text: { type: "string" }, frame: { type: "string" }, pressEnter: { type: "boolean" }, submit: { type: "boolean" } }, required: ["text"], additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.fill", context, async () => {
          const selector = readSelector(input, "browser.fill", true)!;
          if (typeof input.text !== "string") throw new Error("browser.fill requires text");
          const targetPage = await resolvePage(input, "browser.fill");
          if (targetPage.fill) await targetPage.fill(selector, input.text);
          else await targetPage.type(selector, input.text);
          await submitAfterFill(targetPage, input);
          return { ok: true, pageId: targetPage.id, ...(await pageEvidence(targetPage)) };
        });
      },
    },
    {
      name: "browser.hover",
      description: "Hover a page selector, text, role, or coordinates. pageId/page_id is optional and defaults to the active page.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_SELECTOR_PROPERTIES, textTarget: { type: "string" }, role: { type: "string" }, name: { type: "string" }, frame: { type: "string" }, x: { type: "number" }, y: { type: "number" } }, additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.hover", context, async () => {
          const targetPage = await resolvePage(input, "browser.hover");
          if (!targetPage.hover) throw new Error("browser.hover is unavailable in this runtime.");
          await targetPage.hover(actionTarget(input));
          return { ok: true, ...(await pageState(targetPage)) };
        });
      },
    },
    {
      name: "browser.observe",
      description: "Read URL, title, visible text, accessibility tree, frames, and current HTML for evidence. pageId/page_id is optional and defaults to the active page.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES }, additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.observe", context, async () => {
          const p = await resolvePage(input, "browser.observe");
          const evidence = await pageEvidence(p);
          const accessibility = p.accessibility ? await p.accessibility().catch(() => undefined) : undefined;
          return { ...evidence, ...(accessibility ? { accessibility } : {}) };
        });
      },
    },
    {
      name: "browser.action",
      description: "Perform select, scroll, wait, press, hover, back, forward, reload, or dialog handling. pageId/page_id is optional and defaults to the active page.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, action:{type:"string",enum:["select","scroll","wait","press","hover","back","forward","reload","dialog","check","uncheck","drag","upload","download"]}, ...BROWSER_SELECTOR_PROPERTIES, value:{type:"string"}, x:{type:"number"}, y:{type:"number"}, toX:{type:"number"}, toY:{type:"number"}, ms:{type:"number"}, frame:{type:"string"}, files:{type:"array", items:{type:"string"}} }, required:["action"], additionalProperties:false },
      async execute(input, context) {
        return executePageTool("browser.action", context, async () => {
          const p = await resolvePage(input, "browser.action");
          const action = String(input.action);
          if (action === "select") {
            const selector = readSelector(input, "browser.action", true)!;
            if (typeof input.value !== "string") throw new Error("browser.action select requires a value");
            await p.select(selector, input.value);
          } else if (action === "scroll") await p.scroll(Number(input.x ?? 0), Number(input.y ?? 500));
          else if (action === "wait") await p.wait(Number(input.ms ?? 500));
          else if (action === "press") {
            const selector = readSelector(input, "browser.action", false) ?? "body";
            if (typeof input.value !== "string" || !input.value) throw new Error("browser.action press requires a key value");
            await p.press(selector, input.value);
          } else if (action === "hover") {
            if (!p.hover) throw new Error("browser.action hover is unavailable in this runtime.");
            await p.hover(actionTarget(input));
          } else if (action === "dialog") {
            const choice = input.value === "accept" ? "accept" : "dismiss";
            p.setDialogAction?.(choice, typeof input.selector === "string" ? input.selector : undefined);
          } else if (action === "back") await p.back();
          else if (action === "forward") await p.forward();
          else if (action === "reload") await p.reload();
          else if (action === "check" || action === "uncheck") {
            if (!p.setChecked) throw new Error("browser.action checkbox is unavailable in this runtime.");
            await p.setChecked(actionTarget(input), action === "check");
          } else if (action === "drag") {
            if (!p.drag) throw new Error("browser.action drag is unavailable in this runtime.");
            await p.drag(actionTarget(input), {
              ...(typeof input.toX === "number" ? { x: input.toX } : {}),
              ...(typeof input.toY === "number" ? { y: input.toY } : {}),
              ...(typeof input.value === "string" ? { selector: input.value } : {}),
            });
          } else if (action === "download") {
            if (!p.download) throw new Error("browser.action download is unavailable in this runtime.");
            const downloaded = await p.download(readSelector(input, "browser.action", false));
            syncSessionPages();
            return { pageId: p.id, ...downloaded, ...(await pageState(p)), pages: [...pages.keys()] };
          } else if (action === "upload") {
            if (!p.upload) throw new Error("browser.action upload is unavailable in this runtime.");
            const selector = readSelector(input, "browser.action", true)!;
            const files = Array.isArray(input.files) ? input.files.map(String) : [];
            if (files.length === 0) throw new Error("browser.action upload requires files");
            await p.upload(selector, files);
          }
          else throw new Error("browser.action requires a supported action");
          syncSessionPages();
          return { pageId: p.id, ...(await pageEvidence(p)), pages: [...pages.keys()] };
        });
      },
    },
    {
      name: "browser.screenshot",
      description: "Capture the current browser page. pageId/page_id is optional and defaults to the active page.",
      inputSchema: { type:"object", properties:{ ...BROWSER_PAGE_ID_PROPERTIES }, additionalProperties:false },
      async execute(input, context) {
        return executePageTool("browser.screenshot", context, async () => {
          const targetPage = await resolvePage(input, "browser.screenshot");
          const requestedPageId = readPageId(input, "browser.screenshot", false);
          const explicitPage = Boolean(requestedPageId && !isUnusablePageId(requestedPageId) && pages.get(requestedPageId) === targetPage);
          const decode = (image: string): Buffer | undefined => {
            try { return image ? Buffer.from(image, "base64") : undefined; } catch { return undefined; }
          };
          const pageHasContent = async (candidate: typeof targetPage): Promise<boolean> => {
            try {
              const url = await candidate.url();
              if (!url || url === "about:blank") return false;
              const state = await pageState(candidate);
              return Boolean((state.text || "").trim() || (state.title || "").trim());
            } catch {
              return false;
            }
          };
          let chosen = targetPage;
          let image = await chosen.screenshot();
          let bytes = decode(image);
          let blank = bytes ? isBlankPng(bytes) : false;
          // When no page was named and the active page is blank (about:blank, a fresh tab,
          // or a capture taken before render), use the most recent page that has content.
          if (!explicitPage && (blank || !(await pageHasContent(chosen)))) {
            syncSessionPages();
            const candidates = [...pages.values()].reverse().filter((candidate) => candidate.id !== chosen.id);
            for (const candidate of candidates) {
              if (!(await pageHasContent(candidate))) continue;
              const candidateImage = await candidate.screenshot();
              const candidateBytes = decode(candidateImage);
              if (candidateBytes && isBlankPng(candidateBytes)) continue;
              chosen = candidate;
              image = candidateImage;
              bytes = candidateBytes;
              blank = false;
              break;
            }
          }
          if (blank) {
            // Retry once after a short settle; still blank means there is nothing to show.
            await chosen.wait(750).catch(() => undefined);
            image = await chosen.screenshot();
            bytes = decode(image);
            blank = bytes ? isBlankPng(bytes) : false;
          }
          if (blank) return { pageId: chosen.id, screenshotCaptured: false, screenshotSkipped: "blank" };
          return { pageId: chosen.id, imageBase64: image };
        });
      },
    },
    {
      name: "browser.search",
      description: "Search the active page: type query/text into a search box and press Enter. pageId is optional. Optionally goto url first. Prefer this over click on Google's duplicate search buttons.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_URL_PROPERTIES, ...BROWSER_SELECTOR_PROPERTIES, query: { type: "string" }, text: { type: "string" } }, additionalProperties: false },
      async execute(input, context) {
        return withTimeout((async () => {
          const query = [input.query, input.text, input.q].find((value) => typeof value === "string" && value.trim());
          if (typeof query !== "string" || !query.trim()) throw new Error("browser.search requires query or text");
          const targetPage = await resolvePage(input, "browser.search");
          const targetUrl = readUrl(input, "browser.search", false);
          if (targetUrl) await targetPage.goto(targetUrl);
          const selector = readSelector(input, "browser.search", false) ?? "textarea[name='q'], input[name='q'], input[type='search'], input[name='search'], input[type='text']";
          if (targetPage.fill) await targetPage.fill(selector, query);
          else await targetPage.type(selector, query);
          await targetPage.press(selector, "Enter");
          return { ok: true, ...(await pageEvidence(targetPage)) };
        })(), NAVIGATION_TOOL_TIMEOUT_MS, "browser.search", context.signal);
      },
    },
    {
      name: "browser.pdf",
      description: "Read text from a PDF in the current page or after navigating to a PDF URL. pageId is optional.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_URL_PROPERTIES }, additionalProperties: false },
      async execute(input, context) {
        return withTimeout((async () => {
          const targetPage = await resolvePage(input, "browser.pdf");
          const targetUrl = readUrl(input, "browser.pdf", false);
          if (targetUrl) await targetPage.goto(targetUrl);
          if (!targetPage.readPdf) throw new Error("browser.pdf is unavailable in this runtime.");
          return { pageId: targetPage.id, ...(await targetPage.readPdf()) };
        })(), NAVIGATION_TOOL_TIMEOUT_MS, "browser.pdf", context.signal);
      },
    },
    {
      name: "browser.ask",
      description: "Ask the owner in chat for a 2FA/OTP code or other short reply, then wait. Never echo the reply back as a secret in later messages.",
      inputSchema: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"], additionalProperties: false },
      async execute(input) {
        if (typeof input.prompt !== "string" || !input.prompt.trim()) throw new Error("browser.ask requires a prompt");
        const reply = await waitForOwnerText({
          ...(options.ownerId ? { principalId: options.ownerId } : {}),
          prompt: input.prompt.trim().slice(0, 500),
        });
        if (options.ownerId) rememberOwnerSecret(options.ownerId, reply);
        return { received: true };
      },
    },
    {
      name: "browser.otp",
      description: "Fill the last owner OTP/2FA reply into a matching field. The code is never returned.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, ...BROWSER_SELECTOR_PROPERTIES, textTarget: { type: "string" }, role: { type: "string" }, name: { type: "string" } }, additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.otp", context, async () => {
          if (!options.ownerId) throw new Error("OTP fill requires an owner identity.");
          const code = takeOwnerSecret(options.ownerId);
          if (!code) throw new Error("No owner OTP reply is waiting to be filled.");
          const targetPage = await resolvePage(input, "browser.otp");
          const target = actionTarget(input);
          if (targetPage.typeTarget && (target.selector || target.text || target.role)) await targetPage.typeTarget(target, code);
          else await targetPage.type(readSelector(input, "browser.otp", false) ?? "input[autocomplete='one-time-code'], input[name*='otp'], input[name*='code']", code);
          return { ok: true, filled: true, pageId: targetPage.id };
        });
      },
    },
    {
      name: "browser.vault.fill",
      description: "Fill the saved login for the current page origin. Credentials are never returned.",
      inputSchema: { type: "object", properties: { ...BROWSER_PAGE_ID_PROPERTIES, usernameSelector: { type: "string" }, passwordSelector: { type: "string" } }, additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.vault.fill", context, async () => {
          if (!options.ownerId) throw new Error("Vault fill requires an owner identity.");
          const targetPage = await resolvePage(input, "browser.vault.fill");
          const currentUrl = await targetPage.url();
          const credentials = await new CredentialVault(options.ownerId).credentialsForOrigin(currentUrl);
          if (!credentials) throw new Error("No saved login matches this site origin.");
          const userSelector = typeof input.usernameSelector === "string" ? input.usernameSelector : "input[type='email'], input[name*='user'], input[name*='email'], input[type='text']";
          const passSelector = typeof input.passwordSelector === "string" ? input.passwordSelector : "input[type='password']";
          if (targetPage.fill) {
            await targetPage.fill(userSelector, credentials.username);
            await targetPage.fill(passSelector, credentials.password);
          } else {
            await targetPage.type(userSelector, credentials.username);
            await targetPage.type(passSelector, credentials.password);
          }
          return { ok: true, origin: credentials.origin, username: credentials.username, pageId: targetPage.id };
        });
      },
    },
    {
      name: "browser.close",
      description: "Close a browser page or the entire session.",
      inputSchema: { type:"object", properties:{ ...BROWSER_PAGE_ID_PROPERTIES }, additionalProperties:false },
      async execute(input, context) {
        return executePageTool("browser.close", context, () => withLock(async () => {
          dropDeadSession();
          const requestedPageId = readPageId(input, "browser.close", false);
          if (requestedPageId) {
            const id = requestedPageId;
            const value = page(id);
            try {
              await value.close();
            } finally {
              // Never leave a closed or partially-closed page addressable by later actions.
              pages.delete(id);
              if (activePageId === id) activePageId = [...pages.keys()].at(-1);
            }
            return { ok: true, closed: "page", pageId: id };
          }
          if (!session) return { ok: true, closed: "session" };
          const managedProfileSession = activeProfileId !== undefined;
          await disposeUnlocked();
          return managedProfileSession
            ? { ok: true, closed: "run-attachment", profileStillOpen: true }
            : { ok: true, closed: "session" };
        }));
      },
    },
  ];
  if (options.allowLogin && options.profileSessions && options.ownerId) {
    tools.unshift({
      name: "browser.login",
      description: "Open a visible local browser with a new private profile. The user completes sign-in directly in that browser; never request passwords, OTPs, cookies, or tokens in chat.",
      inputSchema: { type: "object", properties: { ...BROWSER_URL_PROPERTIES }, required: ["url"], additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.login", context, () => withLock(async () => {
          const target = readUrl(input, "browser.login", true)!;
          if (session) await disposeUnlocked();
          const { profile, session: persistentSession } = await options.profileSessions!.create(options.ownerId!);
          try {
            session = persistentSession;
            activeProfileId = profile.id;
            const value = await session.newPage();
            pages.set(value.id, value);
            rememberPage(value.id);
            await value.goto(target);
            return { profileId: profile.id, pageId: value.id, url: await value.url(), loginHandoff: "Complete sign-in in the visible browser window. Do not paste credentials into Sofia chat." };
          } catch (error) {
            await disposeUnlocked().catch(() => undefined);
            await options.profileSessions!.revoke(options.ownerId!, profile.id).catch(() => undefined);
            throw error;
          }
        }));
      },
    });
    tools.unshift({
      name: "browser.profile.list",
      description: "List this user's saved browser profile IDs and timestamps; never return cookies or credential data.",
      inputSchema: { type: "object", additionalProperties: false },
      async execute() {
        const profiles = await options.profileSessions!.list(options.ownerId!);
        return { profiles: profiles.map(({ id, createdAt, lastUsedAt }) => ({ id, createdAt, lastUsedAt })) };
      },
    });
    tools.unshift({
      name: "browser.profile.revoke",
      description: "Close the current browser session and permanently revoke one of this user's saved browser profiles.",
      inputSchema: { type: "object", properties: { profileId: { type: "string" } }, required: ["profileId"], additionalProperties: false },
      async execute(input, context) {
        return executePageTool("browser.profile.revoke", context, () => withLock(async () => {
          if (activeProfileId === String(input.profileId)) await disposeUnlocked();
          await options.profileSessions!.revoke(options.ownerId!, String(input.profileId));
          return { ok: true, revoked: true };
        }));
      },
    });
  }
  return tools;
}
