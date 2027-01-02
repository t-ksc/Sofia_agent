import { hashFrameBytes } from "./frame-diff.js";
import type { ComputerUseConfig } from "./config.js";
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
  locator(selector: string): { innerText(): Promise<string>; click(): Promise<void> };
  getByRole?(role: string, options?: Record<string, unknown>): { click(): Promise<void>; first?(): { click(): Promise<void> } };
  screenshot(options?: Record<string, unknown>): Promise<Buffer>;
  waitForTimeout(ms: number): Promise<void>;
  accessibility?: { snapshot(): Promise<unknown> };
  close(): Promise<void>;
}

interface CdpLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (payload: { data?: string; metadata?: { deviceWidth?: number; deviceHeight?: number }; sessionId?: number }) => void): void;
  detach(): Promise<void>;
}

export class BrowserComputerSurface implements ComputerSurface {
  readonly kind = "browser" as const;
  private browser: BrowserLike | undefined;
  private context: ContextLike | undefined;
  private page: PageLike | undefined;

  constructor(
    private readonly config: ComputerUseConfig,
    private readonly playwrightLoader: () => Promise<PlaywrightLike> = async () => {
      return await import("playwright") as unknown as PlaywrightLike;
    },
  ) {}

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
  }

  async stop(): Promise<void> {
    await this.page?.close().catch(() => undefined);
    await this.context?.close().catch(() => undefined);
    await this.browser?.close().catch(() => undefined);
    this.page = undefined;
    this.context = undefined;
    this.browser = undefined;
  }

  async capture(options?: { maxWidth?: number; quality?: number }): Promise<ComputerFrame> {
    const page = this.requirePage();
    const quality = options?.quality ?? this.config.jpegQuality;
    const bytes = await page.screenshot({ type: "jpeg", quality, fullPage: false });
    return {
      mimeType: "image/jpeg",
      bytes,
      width: options?.maxWidth ?? this.config.frameMaxWidth,
      height: Math.round((options?.maxWidth ?? this.config.frameMaxWidth) * this.config.screen.height / this.config.screen.width),
      hash: hashFrameBytes(bytes),
      capturedAt: Date.now(),
    };
  }

  async capturePng(): Promise<ComputerFrame> {
    const page = this.requirePage();
    const bytes = await page.screenshot({ type: "png", fullPage: false });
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
    const page = this.requirePage();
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
    return { url: page.url(), title, tree };
  }

  async fingerprint(): Promise<string> {
    const page = this.requirePage();
    const tree = await this.observeTree();
    const shot = await page.screenshot({ type: "jpeg", quality: 30 });
    return page.url() + "::" + tree.title + "::" + hashFrameBytes(shot) + "::" + tree.tree.slice(0, 500);
  }

  async execute(action: ComputerAction): Promise<void> {
    const page = this.requirePage();
    if (action.type === "goto") {
      await page.goto(action.url, { waitUntil: "domcontentloaded", timeout: 20_000 });
      return;
    }
    if (action.type === "launch") {
      return;
    }
    if (action.type === "click") {
      if (action.selector) {
        await page.click(action.selector);
        return;
      }
      if (action.role && page.getByRole) {
        await page.getByRole(action.role, action.name ? { name: action.name } : {}).click();
        return;
      }
      await page.mouse.click(action.x ?? 0, action.y ?? 0, { button: action.button ?? "left" });
      return;
    }
    if (action.type === "type") {
      if (action.selector && page.fill) await page.fill(action.selector, action.text);
      else if (page.keyboard) await page.keyboard.type(action.text);
      return;
    }
    if (action.type === "key") {
      await page.keyboard?.press(action.key);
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
      if (action.selector) await page.locator(action.selector).innerText();
      else await page.waitForTimeout(action.ms ?? 250);
    }
  }

  async startScreencast(onFrame: (frame: ComputerFrame) => void): Promise<() => Promise<void>> {
    const page = this.requirePage();
    const context = this.context;
    if (!context?.newCDPSession) {
      const timer = setInterval(() => {
        void this.capture().then(onFrame).catch(() => undefined);
      }, Math.max(80, Math.round(1000 / this.config.fps)));
      timer.unref?.();
      return async () => clearInterval(timer);
    }
    const cdp = await context.newCDPSession(page);
    cdp.on("Page.screencastFrame", (payload) => {
      if (!payload.data) return;
      const bytes = Buffer.from(payload.data, "base64");
      onFrame({
        mimeType: "image/jpeg",
        bytes,
        width: payload.metadata?.deviceWidth ?? this.config.screen.width,
        height: payload.metadata?.deviceHeight ?? this.config.screen.height,
        hash: hashFrameBytes(bytes),
        capturedAt: Date.now(),
      });
      if (payload.sessionId !== undefined) {
        void cdp.send("Page.screencastFrameAck", { sessionId: payload.sessionId }).catch(() => undefined);
      }
    });
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: this.config.jpegQuality,
      maxWidth: this.config.frameMaxWidth,
      maxHeight: Math.round(this.config.frameMaxWidth * this.config.screen.height / this.config.screen.width),
      everyNthFrame: this.config.speed === "fastest" ? 1 : 2,
    });
    return async () => {
      await cdp.send("Page.stopScreencast").catch(() => undefined);
      await cdp.detach().catch(() => undefined);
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
