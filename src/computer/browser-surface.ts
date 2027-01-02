import { hashFrameBytes } from "./frame-diff.js";
import type { ComputerUseConfig } from "./config.js";
import type { ClickMemoryStore } from "./click-memory.js";
import type { ComputerAction, ComputerFrame, ComputerSurface } from "./types.js";

interface PlaywrightLike {
  chromium: {
    launch(options: Record<string, unknown>): Promise<BrowserLike>;
  };
}

interface BrowserLike {
  newContext(options?: Record<string, unknown>): Promise<ContextLike>;
  close(): Promise<void>;
}

interface ContextLike {
  newPage(): Promise<PageLike>;
  pages?(): PageLike[];
  on?(event: "page", listener: (page: PageLike) => void): void;
  newCDPSession?(page: PageLike): Promise<CdpLike>;
  close(): Promise<void>;
}

interface PageLike {
  url(): string;
  title(): Promise<string>;
  content(): Promise<string>;
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>;
  click(selector: string, options?: Record<string, unknown>): Promise<void>;
  fill?(selector: string, text: string): Promise<void>;
  type?(selector: string, text: string): Promise<void>;
  keyboard?: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  mouse: {
    click(x: number, y: number, options?: Record<string, unknown>): Promise<void>;
    move?(x: number, y: number): Promise<void>;
    down?(): Promise<void>;
    up?(): Promise<void>;
    wheel(dx: number, dy: number): Promise<void>;
  };
  locator(selector: string): { innerText(): Promise<string>; click(): Promise<void>; waitFor?(options?: Record<string, unknown>): Promise<void>; fill?(text: string): Promise<void> };
  getByRole?(role: string, options?: Record<string, unknown>): { click(): Promise<void>; first?(): { click(): Promise<void> } };
  screenshot(options?: Record<string, unknown>): Promise<Buffer>;
  waitForTimeout(ms: number): Promise<void>;
  accessibility?: { snapshot(): Promise<unknown> };
  evaluate?<T>(expression: string): Promise<T>;
  close(): Promise<void>;
  isClosed?(): boolean;
  bringToFront?(): Promise<void>;
  on?(event: "close" | "popup", listener: (page?: PageLike) => void): void;
}

interface CdpLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (payload: { data?: string; metadata?: { deviceWidth?: number; deviceHeight?: number }; sessionId?: number }) => void): void;
  detach(): Promise<void>;
}

/** Only persist selectors anchored to stable, explicit DOM attributes. */
export function isStableClickSelector(selector: string): boolean {
  const value = selector.trim();
  if (!value || value.length > 2048) return false;
  return /^#[A-Za-z_][\w-]*$/.test(value)
    || /^\[data-testid=(?:"[^"]+"|'[^']+')\]$/.test(value)
    || /^\[name=(?:"[^"]+"|'[^']+')\]$/.test(value)
    || /^\[role=(?:"[^"]+"|'[^']+')\]\[aria-label=(?:"[^"]+"|'[^']+')\]$/.test(value)
    || /^\[aria-label=(?:"[^"]+"|'[^']+')\]$/.test(value);
}

export function scaleComputerCoordinates(
  x: number,
  y: number,
  frameWidth: number,
  frameHeight: number,
  screenWidth: number,
  screenHeight: number,
): { x: number; y: number } {
  return {
    x: Math.max(0, Math.min(screenWidth - 1, Math.round(x * screenWidth / Math.max(1, frameWidth)))),
    y: Math.max(0, Math.min(screenHeight - 1, Math.round(y * screenHeight / Math.max(1, frameHeight)))),
  };
}

export class BrowserComputerSurface implements ComputerSurface {
  readonly kind = "browser" as const;
  private browser: BrowserLike | undefined;
  private context: ContextLike | undefined;
  private page: PageLike | undefined;
  private readonly pages: PageLike[] = [];
  private frameWidth: number;
  private frameHeight: number;
  private readonly learnedTargets = new Map<string, string>();
  private readonly pendingTargets = new Map<string, string>();
  private hydratedOrigin = "";
  private manualPageSelection = false;

  constructor(
    private readonly config: ComputerUseConfig,
    private readonly playwrightLoader: () => Promise<PlaywrightLike> = async () => {
      return await import("playwright") as unknown as PlaywrightLike;
    },
    private readonly clickMemory: ClickMemoryStore | undefined = undefined,
  ) {
    this.frameWidth = config.screen.width;
    this.frameHeight = config.screen.height;
  }

  async start(): Promise<void> {
    const playwright = await this.playwrightLoader();
    const headed = this.config.desktopEnabled && Boolean(process.env.DISPLAY || this.config.display);
    this.browser = await playwright.chromium.launch({
      headless: !headed,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    this.context = await this.browser.newContext({
      viewport: { width: this.config.screen.width, height: this.config.screen.height },
    });
    this.page = await this.context.newPage();
    this.trackPage(this.page);
    // Playwright emits a context-level page event for both new tabs and popups.
    // Switch the active surface to the newest page so the next observation and
    // planner turn operate on the page the site just opened.
    this.context.on?.("page", (page) => this.trackPage(page, true));
  }

  private trackPage(page: PageLike, activate = false): void {
    if (!this.pages.includes(page)) {
      this.pages.push(page);
      page.on?.("close", () => {
        const index = this.pages.indexOf(page);
        if (index >= 0) this.pages.splice(index, 1);
        if (this.page === page) {
          this.page = [...this.pages].reverse().find((candidate) => !candidate.isClosed?.());
        }
      });
      page.on?.("popup", (popup) => {
        if (popup) this.trackPage(popup, true);
      });
    }
    if (activate || !this.page || this.page.isClosed?.()) { this.page = page; this.manualPageSelection = false; }
  }

  private async activateLatestPage(): Promise<PageLike> {
    const candidates = (this.context?.pages?.() ?? this.pages).filter((candidate) => !candidate.isClosed?.());
    for (const candidate of candidates) this.trackPage(candidate);
    if (this.manualPageSelection && this.page && !this.page.isClosed?.()) return this.page;
    const latest = candidates[candidates.length - 1];
    if (latest && latest !== this.page) {
      this.page = latest;
      await latest.bringToFront?.().catch(() => undefined);
    }
    return this.requirePage();
  }

  async stop(): Promise<void> {
    await this.page?.close().catch(() => undefined);
    await this.context?.close().catch(() => undefined);
    await this.browser?.close().catch(() => undefined);
    this.page = undefined;
    this.pages.length = 0;
    this.context = undefined;
    this.browser = undefined;
  }

  async capture(options?: { maxWidth?: number; quality?: number }): Promise<ComputerFrame> {
    const page = await this.activateLatestPage();
    const quality = options?.quality ?? this.config.jpegQuality;
    const bytes = await page.screenshot({ type: "jpeg", quality, fullPage: false });
    this.frameWidth = this.config.screen.width;
    this.frameHeight = this.config.screen.height;
    // Playwright returns the viewport screenshot at CSS-pixel dimensions. Do not
    // label it with frameMaxWidth unless the bytes were actually resized: the
    // vision model uses the image dimensions to produce mouse coordinates.
    return {
      mimeType: "image/jpeg",
      bytes,
      width: this.config.screen.width,
      height: this.config.screen.height,
      hash: hashFrameBytes(bytes),
      capturedAt: Date.now(),
    };
  }

  async capturePng(): Promise<ComputerFrame> {
    const page = await this.activateLatestPage();
    const bytes = await page.screenshot({ type: "png", fullPage: false });
    this.frameWidth = this.config.screen.width;
    this.frameHeight = this.config.screen.height;
    return {
      mimeType: "image/png",
      bytes,
      width: this.config.screen.width,
      height: this.config.screen.height,
      hash: hashFrameBytes(bytes),
      capturedAt: Date.now(),
    };
  }

  async observeTree(): Promise<{ url?: string; title?: string; tree: string }> {
    const page = await this.activateLatestPage();
    const title = await page.title().catch(() => "");
    let tree = "";
    try {
      const snapshot = await page.accessibility?.snapshot();
      tree = snapshot ? JSON.stringify(snapshot).slice(0, 8_000) : "";
    } catch {
      tree = "";
    }
    if (!tree) {
      tree = (await page.locator("body").innerText().catch(() => "")).slice(0, 8_000);
    }

    // Give the planner actionable evidence, not only page prose. This is a
    // read-only DOM inspection: visible controls get labels, roles and viewport
    // coordinates so Sofia can prefer semantic clicks and recover from misses.
    const controls = await page.evaluate?.<Array<{
      tag: string; role: string; name: string; selector: string;
      x: number; y: number; width: number; height: number; disabled: boolean;
    }>>(`(() => {
      const nodes = Array.from(document.querySelectorAll(
        'button, a[href], input, textarea, select, [role="button"], [role="link"], [role="menuitem"], [role="option"], [role="tab"]'
      ));
      return nodes.slice(0, 100).flatMap((node) => {
        const el = node;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (rect.width < 2 || rect.height < 2 || style.visibility === 'hidden' ||
            style.display === 'none' || Number(style.opacity) === 0) return [];
        const input = el;
        const name = (el.getAttribute('aria-label') || el.getAttribute('title') ||
          el.innerText || input.placeholder || input.value || '').trim().replace(/\\s+/g, ' ').slice(0, 160);
        const role = el.getAttribute('role') ||
          (el.tagName === 'A' ? 'link' : el.tagName === 'BUTTON' ? 'button' :
          el.tagName === 'INPUT' ? (input.type === 'checkbox' ? 'checkbox' : input.type === 'radio' ? 'radio' : 'textbox') :
          el.tagName.toLowerCase());
        let selector = el.id ? '#' + CSS.escape(el.id) : '';
        if (!selector && el.getAttribute('data-testid')) selector = '[data-testid="' + el.getAttribute('data-testid') + '"]';
        if (!selector) {
          const aria = el.getAttribute('aria-label');
          const role = el.getAttribute('role') ||
            (el.tagName === 'BUTTON' ? 'button' : el.tagName === 'A' ? 'link' : '');
          if (aria && role) {
            selector = '[role="' + CSS.escape(role) + '"][aria-label="' + CSS.escape(aria) + '"]';
          }
        }
        return [{ tag: el.tagName.toLowerCase(), role, name, selector,
          x: Math.round(rect.x), y: Math.round(rect.y),
          width: Math.round(rect.width), height: Math.round(rect.height),
          disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') }];
      });
    })()`).catch(() => []) ?? [];
    if (controls.length) {
      tree += "\nINTERACTIVE CONTROLS (visible viewport coordinates):\n" +
        controls.map((item) => JSON.stringify(item)).join("\n");
    }
    const openPages = (this.context?.pages?.() ?? this.pages).filter((candidate) => !candidate.isClosed?.());
    if (openPages.length > 1) {
      const tabSummary = await Promise.all(openPages.map(async (candidate, index) => ({
        index,
        active: candidate === page,
        url: candidate.url(),
        title: await candidate.title().catch(() => ""),
      })));
      tree += "\nOPEN TABS (zero-based indexes; active tab marked true):\n" + tabSummary
        .map((tab) => JSON.stringify(tab)).join("\n");
    }
    return { url: page.url(), title, tree: tree.slice(0, 12_000) };
  }

  async fingerprint(): Promise<string> {
    const tree = await this.observeTree();
    // observeTree may activate a newly opened popup; read the screenshot from
    // the same selected page after that activation to avoid mixed-tab evidence.
    const page = this.requirePage();
    const shot = await page.screenshot({ type: "jpeg", quality: 30 });
    return page.url() + "::" + tree.title + "::" + hashFrameBytes(shot) + "::" + tree.tree.slice(0, 500);
  }

  /**
   * Persist a target that produced a verified state transition for this browser
   * session. Coordinate clicks are mapped back to a DOM selector before input,
   * allowing later attempts at the same visual target to use a stable locator.
   */
  async rememberSuccessfulAction(action: ComputerAction): Promise<void> {
    if (action.type !== "click") return;
    const key = this.actionTargetKey(action);
    const selector = this.pendingTargets.get(key) ?? action.selector;
    if (selector && isStableClickSelector(selector)) {
      this.learnedTargets.set(key, selector);
      const origin = this.currentOrigin();
      if (origin) await this.clickMemory?.remember({ key, origin, selector });
    }
    this.pendingTargets.delete(key);
  }

  private currentOrigin(): string {
    try { return new URL(this.requirePage().url()).origin; } catch { return ""; }
  }

  private async hydrateClickMemory(): Promise<void> {
    const origin = this.currentOrigin();
    if (!origin || origin === this.hydratedOrigin) return;
    this.hydratedOrigin = origin;
    if (!this.clickMemory) return;
    for (const target of await this.clickMemory.list(origin)) {
      this.learnedTargets.set(target.key, target.selector);
    }
  }

  private actionTargetKey(action: Extract<ComputerAction, { type: "click" }>): string {
    if (action.role || action.name) {
      return "semantic:" + (action.role ?? "") + ":" + (action.name ?? "");
    }
    if (action.selector) return "selector:" + action.selector;
    return "point:" + (action.x ?? "") + ":" + (action.y ?? "");
  }

  private async selectorAtPoint(x: number, y: number): Promise<string | undefined> {
    const page = this.requirePage();
    return page.evaluate?.<string | undefined>(`(() => {
      const el = document.elementFromPoint(${Math.round(x)}, ${Math.round(y)});
      if (!(el instanceof Element)) return undefined;
      const target = el.closest('button, a[href], input, textarea, select, [role], [data-testid]') || el;
      if (target.id) return '#' + CSS.escape(target.id);
      const testId = target.getAttribute('data-testid');
      if (testId) return '[data-testid="' + CSS.escape(testId) + '"]';
      const aria = target.getAttribute('aria-label');
      const role = target.getAttribute('role');
      if (aria && role) return '[role="' + CSS.escape(role) + '"][aria-label="' + CSS.escape(aria) + '"]';
      const tag = target.tagName.toLowerCase();
      // Do not persist positional selectors: a responsive layout or inserted
      // banner can make nth-of-type point at a different control next time.
      return undefined;
    })()`).catch(() => undefined);
  }

  async execute(action: ComputerAction): Promise<void> {
    const page = await this.activateLatestPage();
    if (action.type === "tab_switch") {
      const openPages = (this.context?.pages?.() ?? this.pages).filter((candidate) => !candidate.isClosed?.());
      const target = openPages[action.index];
      if (!target) throw new Error("Tab index " + action.index + " is not open.");
      this.trackPage(target);
      this.page = target;
      this.manualPageSelection = true;
      await target.bringToFront?.();
      return;
    }
    if (action.type === "tab_close") {
      const openPages = (this.context?.pages?.() ?? this.pages).filter((candidate) => !candidate.isClosed?.());
      const index = action.index ?? openPages.indexOf(page);
      const target = openPages[index];
      if (!target) throw new Error("Tab index " + index + " is not open.");
      if (openPages.length <= 1) throw new Error("Cannot close the last browser tab.");
      const wasActive = target === this.page;
      await target.close();
      const remaining = (this.context?.pages?.() ?? this.pages).filter((candidate) => !candidate.isClosed?.());
      if (wasActive) {
        this.page = remaining[Math.min(index, remaining.length - 1)] ?? remaining[remaining.length - 1];
        this.manualPageSelection = true;
        await this.page?.bringToFront?.();
      }
      return;
    }
    if (action.type === "goto") {
      await page.goto(action.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      return;
    }
    if (action.type === "launch") {
      throw new Error("Launching desktop applications is not supported by the browser surface. Use the desktop computer surface.");
    }
    if (action.type === "click") {
      await this.hydrateClickMemory();
      let semanticError: unknown;
      const targetKey = this.actionTargetKey(action);
      const rememberedSelector = this.learnedTargets.get(targetKey);
      if (rememberedSelector) {
        try {
          await page.locator(rememberedSelector).click();
          this.pendingTargets.set(targetKey, rememberedSelector);
          return;
        } catch {
          this.learnedTargets.delete(targetKey);
        }
      }
      if (action.selector) {
        try {
          await page.click(action.selector);
          this.pendingTargets.set(targetKey, action.selector);
          return;
        } catch (error) {
          semanticError = error;
        }
      }
      if (action.role && page.getByRole) {
        try {
          await page.getByRole(action.role, action.name ? { name: action.name } : {}).click();
          if (action.selector) this.pendingTargets.set(targetKey, action.selector);
          return;
        } catch (error) {
          semanticError = error;
        }
      }
      if (action.name) {
        try {
          await page.locator('text=' + JSON.stringify(action.name)).click();
          if (action.selector) this.pendingTargets.set(targetKey, action.selector);
          return;
        } catch (error) {
          semanticError = error;
        }
      }
      if (typeof action.x === "number" && typeof action.y === "number") {
        const point = scaleComputerCoordinates(
          action.x, action.y,
          this.frameWidth, this.frameHeight,
          this.config.screen.width, this.config.screen.height,
        );
        const targetSelector = await this.selectorAtPoint(point.x, point.y);
        await page.mouse.click(point.x, point.y, { button: action.button ?? "left" });
        if (targetSelector) this.pendingTargets.set(targetKey, targetSelector);
        return;
      }
      if (semanticError instanceof Error) throw semanticError;
      throw new Error("Click requires a selector, role/name, or screenshot coordinates.");
      return;
    }
    if (action.type === "type") {
      if (action.selector) {
        if (page.fill) {
          await page.fill(action.selector, action.text);
          return;
        }
        const locator = page.locator(action.selector);
        if (locator.fill) {
          await locator.fill(action.text);
          return;
        }
        throw new Error("This browser adapter cannot fill the requested selector.");
      }
      if (!page.keyboard) throw new Error("Keyboard input is unavailable in this browser session.");
      await page.keyboard.type(action.text);
      return;
    }
    if (action.type === "key") {
      if (!page.keyboard) throw new Error("Keyboard input is unavailable in this browser session.");
      await page.keyboard.press(action.key);
      return;
    }
    if (action.type === "scroll") {
      await page.mouse.wheel(action.dx ?? 0, action.dy ?? 400);
      return;
    }
    if (action.type === "drag") {
      await page.mouse.move?.(action.fromX, action.fromY);
      await page.mouse.down?.();
      await page.mouse.move?.(action.toX, action.toY);
      await page.mouse.up?.();
      return;
    }
    if (action.type === "wait") {
      if (action.selector) {
        const locator = page.locator(action.selector);
        if (locator.waitFor) await locator.waitFor({ state: "visible", timeout: 10_000 });
        else await locator.innerText();
        return;
      }
      if (action.text) {
        const locator = page.locator("text=" + JSON.stringify(action.text));
        if (locator.waitFor) await locator.waitFor({ state: "visible", timeout: 10_000 });
        else await locator.innerText();
        return;
      }
      await page.waitForTimeout(action.ms ?? 250);
    }
  }

  async startScreencast(onFrame: (frame: ComputerFrame) => void): Promise<() => Promise<void>> {
    // Always capture the currently selected Playwright page. A CDP screencast
    // is page-bound and would otherwise keep showing the tab active at startup.
    let stopped = false;
    let capturing = false;
    const timer = setInterval(() => {
      if (stopped || capturing) return;
      capturing = true;
      void this.capture({ quality: this.config.jpegQuality })
        .then((frame) => { if (!stopped) onFrame(frame); })
        .catch(() => undefined)
        .finally(() => { capturing = false; });
    }, Math.max(80, Math.round(1000 / this.config.fps)));
    timer.unref?.();
    try { onFrame(await this.capture({ quality: this.config.jpegQuality })); } catch { /* next session observation reports errors */ }
    return async () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  currentPage(): PageLike {
    return this.requirePage();
  }

  private requirePage(): PageLike {
    if (!this.page) throw new Error("Browser surface is not started.");
    return this.page;
  }
}
