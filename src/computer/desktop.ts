import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { hashFrameBytes } from "./frame-diff.js";
import type { ComputerUseConfig } from "./config.js";
import type { ComputerAction, ComputerFrame, ComputerSurface } from "./types.js";

const execFileAsync = promisify(execFile);

const APP_COMMANDS: Record<string, { command: string; args: string[] }> = {
  chromium: { command: "chromium", args: ["--no-sandbox", "--no-first-run", "--disable-gpu", "--disable-dev-shm-usage"] },
  chrome: { command: "google-chrome", args: ["--no-first-run", "--disable-gpu"] },
  terminal: { command: "xfce4-terminal", args: [] },
  xterm: { command: "xterm", args: [] },
  files: { command: "thunar", args: [] },
  pcmanfm: { command: "pcmanfm", args: [] },
  libreoffice: { command: "libreoffice", args: ["--norestore"] },
};

async function commandExists(command: string): Promise<boolean> {
  try {
    await execFileAsync("which", [command], { timeout: 3_000 });
    return true;
  } catch {
    return false;
  }
}

async function run(command: string, args: string[], env: NodeJS.ProcessEnv, timeout = 8_000): Promise<Buffer> {
  const { stdout } = await execFileAsync(command, args, { env, timeout, maxBuffer: 12 * 1024 * 1024, encoding: "buffer" });
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
}

export class VirtualDesktop {
  private xvfb: ChildProcess | undefined;
  private wm: ChildProcess | undefined;
  readonly env: NodeJS.ProcessEnv;

  constructor(private readonly config: ComputerUseConfig) {
    this.env = { ...process.env, DISPLAY: config.display };
  }

  async start(): Promise<void> {
    if (!(await commandExists("Xvfb"))) throw new Error("Xvfb is not installed.");
    this.xvfb = spawn("Xvfb", [this.config.display, "-screen", "0", this.config.screen.width + "x" + this.config.screen.height + "x24", "-nolisten", "tcp"], {
      stdio: "ignore",
      env: this.env,
    });
    const readyDeadline = Date.now() + 8_000;
    let ready = false;
    while (Date.now() < readyDeadline) {
      if (this.xvfb.exitCode !== null) throw new Error("Xvfb exited before the virtual display became ready.");
      try {
        await execFileAsync("xdpyinfo", ["-display", this.config.display], { env: this.env, timeout: 1_000 });
        ready = true;
        break;
      } catch {
        await delay(100);
      }
    }
    if (!ready) {
      this.xvfb.kill();
      this.xvfb = undefined;
      throw new Error("Virtual display did not become ready within 8 seconds.");
    }
    const wm = (await commandExists("fluxbox")) ? "fluxbox" : (await commandExists("openbox")) ? "openbox" : undefined;
    if (wm) {
      this.wm = spawn(wm, [], { stdio: "ignore", env: this.env, detached: true });
      this.wm.unref();
    }
  }

  async stop(): Promise<void> {
    this.wm?.kill();
    this.xvfb?.kill();
    this.wm = undefined;
    this.xvfb = undefined;
  }
}

export class DesktopComputerSurface implements ComputerSurface {
  readonly kind = "desktop" as const;
  private desktop: VirtualDesktop | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly config: ComputerUseConfig) {}

  async start(): Promise<void> {
    this.desktop = new VirtualDesktop(this.config);
    await this.desktop.start();
    await this.launch("chromium").catch(() => undefined);
    if (this.config.heavyApps) await this.launch("libreoffice").catch(() => undefined);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.desktop?.stop();
    this.desktop = undefined;
  }

  async capture(options?: { maxWidth?: number; quality?: number }): Promise<ComputerFrame> {
    const env = this.requireEnv();
    const maxWidth = options?.maxWidth ?? this.config.frameMaxWidth;
    let bytes: Buffer;
    if (await commandExists("ffmpeg")) {
      bytes = await run("ffmpeg", ["-loglevel", "error", "-f", "x11grab", "-video_size", this.config.screen.width + "x" + this.config.screen.height, "-i", this.config.display, "-frames:v", "1", "-vf", "scale=" + maxWidth + ":-1", "-q:v", "5", "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1"], env, 8_000);
      return frameFrom("image/jpeg", bytes, maxWidth, Math.round(maxWidth * this.config.screen.height / this.config.screen.width));
    }
    bytes = await run("xwd", ["-root", "-silent"], env, 8_000);
    return frameFrom("image/png", bytes, this.config.screen.width, this.config.screen.height);
  }

  async observeTree(): Promise<{ url?: string; title?: string; tree: string }> {
    const env = this.requireEnv();
    try {
      const windows = await run("xdotool", ["search", "--onlyvisible", "--name", "."], env, 4_000);
      return { title: "desktop", tree: windows.toString("utf8").slice(0, 4_000) };
    } catch {
      return { title: "desktop", tree: "desktop" };
    }
  }

  async fingerprint(): Promise<string> {
    const frame = await this.capture({ maxWidth: 320 });
    const tree = await this.observeTree();
    return frame.hash + "::" + tree.tree;
  }

  async execute(action: ComputerAction): Promise<void> {
    const env = this.requireEnv();
    if (action.type === "launch") {
      await this.launch(action.applicationId);
      return;
    }
    if (action.type === "goto") {
      await this.launch("chromium");
      await delay(400);
      await run("xdotool", ["key", "--clearmodifiers", "ctrl+l"], env);
      await run("xdotool", ["type", "--clearmodifiers", "--delay", "0", "--", action.url], env);
      await run("xdotool", ["key", "--clearmodifiers", "Return"], env);
      return;
    }
    if (action.type === "click") {
      const x = Math.round(action.x ?? 0);
      const y = Math.round(action.y ?? 0);
      const button = action.button === "right" ? "3" : action.button === "middle" ? "2" : "1";
      await run("xdotool", ["mousemove", "--sync", String(x), String(y), "click", "--clearmodifiers", button], env);
      return;
    }
    if (action.type === "type") {
      await run("xdotool", ["type", "--clearmodifiers", "--delay", "0", "--", action.text], env);
      return;
    }
    if (action.type === "key") {
      await run("xdotool", ["key", "--clearmodifiers", action.key], env);
      return;
    }
    if (action.type === "scroll") {
      const dy = action.dy ?? 0;
      const button = dy < 0 ? "4" : "5";
      const steps = Math.min(12, Math.max(1, Math.round(Math.abs(dy) / 80) || 1));
      for (let i = 0; i < steps; i += 1) await run("xdotool", ["click", button], env);
      return;
    }
    if (action.type === "drag") {
      await run("xdotool", ["mousemove", "--sync", String(Math.round(action.fromX)), String(Math.round(action.fromY)), "mousedown", "1", "mousemove", "--sync", String(Math.round(action.toX)), String(Math.round(action.toY)), "mouseup", "1"], env);
      return;
    }
    if (action.type === "wait") {
      await delay(action.ms ?? 250);
    }
  }

  async startScreencast(onFrame: (frame: ComputerFrame) => void): Promise<() => Promise<void>> {
    const interval = Math.max(80, Math.round(1000 / this.config.fps));
    this.timer = setInterval(() => {
      void this.capture().then(onFrame).catch(() => undefined);
    }, interval);
    this.timer.unref?.();
    return async () => {
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
    };
  }

  async launch(applicationId: string): Promise<void> {
    const mapped = APP_COMMANDS[applicationId];
    if (!mapped) throw new Error("Application is not allowlisted: " + applicationId);
    if (!(await commandExists(mapped.command))) {
      if (applicationId === "chromium" && (await commandExists("google-chrome"))) {
        spawn("google-chrome", ["--no-first-run", "--disable-gpu", "--no-sandbox"], { stdio: "ignore", env: this.requireEnv(), detached: true }).unref();
        return;
      }
      throw new Error("Application is not installed: " + applicationId);
    }
    spawn(mapped.command, mapped.args, { stdio: "ignore", env: this.requireEnv(), detached: true }).unref();
  }

  private requireEnv(): NodeJS.ProcessEnv {
    if (!this.desktop) throw new Error("Virtual desktop is not started.");
    return this.desktop.env;
  }
}

function frameFrom(mimeType: "image/png" | "image/jpeg", bytes: Uint8Array, width: number, height: number): ComputerFrame {
  return { mimeType, bytes, width, height, hash: hashFrameBytes(bytes), capturedAt: Date.now() };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
