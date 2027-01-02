import { hashFrameBytes } from "./frame-diff.js";
import { createSolidPng, decodePng, encodePng } from "./png.js";
import type { ComputerAction, ComputerFrame, ComputerSurface } from "./types.js";

export interface MemorySurfaceState {
  url: string;
  title: string;
  tree: string;
  clicks: Array<{ x: number; y: number }>;
  typed: string[];
  keys: string[];
  launched: string[];
}

/** In-memory surface for unit tests and the local fixture benchmark. */
export class MemoryComputerSurface implements ComputerSurface {
  readonly kind = "browser" as const;
  readonly state: MemorySurfaceState = {
    url: "about:blank",
    title: "Fixture",
    tree: "button Start",
    clicks: [],
    typed: [],
    keys: [],
    launched: [],
  };
  private started = false;
  private color: [number, number, number, number] = [30, 30, 30, 255];
  failNextVerification = false;

  async start(): Promise<void> {
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
  }

  async capture(): Promise<ComputerFrame> {
    this.assertStarted();
    const bytes = createSolidPng(64, 48, this.color);
    return {
      mimeType: "image/png",
      bytes,
      width: 64,
      height: 48,
      hash: hashFrameBytes(bytes),
      capturedAt: Date.now(),
    };
  }

  async observeTree(): Promise<{ url?: string; title?: string; tree: string }> {
    this.assertStarted();
    return { url: this.state.url, title: this.state.title, tree: this.state.tree };
  }

  async fingerprint(): Promise<string> {
    return [this.state.url, this.state.title, this.state.tree, this.color.join(","), this.state.typed.join("|")].join("::");
  }

  async execute(action: ComputerAction): Promise<void> {
    this.assertStarted();
    if (this.failNextVerification) {
      this.failNextVerification = false;
      return;
    }
    if (action.type === "goto") {
      this.state.url = action.url;
      this.state.title = "Opened";
      this.state.tree = "link Home\nbutton Continue";
      this.bump();
      return;
    }
    if (action.type === "click") {
      this.state.clicks.push({ x: action.x ?? 0, y: action.y ?? 0 });
      this.state.tree = "heading Done\nbutton Continue";
      this.bump();
      return;
    }
    if (action.type === "type") {
      this.state.typed.push(action.text);
      this.state.tree = "textbox " + action.text;
      this.bump();
      return;
    }
    if (action.type === "key") {
      this.state.keys.push(action.key);
      this.bump();
      return;
    }
    if (action.type === "scroll" || action.type === "drag" || action.type === "wait") {
      if (action.type !== "wait") this.bump();
      return;
    }
    if (action.type === "launch") {
      this.state.launched.push(action.applicationId);
      this.state.tree = "window " + action.applicationId;
      this.bump();
    }
  }

  paintMarker(x: number, y: number): Uint8Array {
    const png = createSolidPng(64, 48, this.color);
    const image = decodePng(png);
    const i = (Math.max(0, Math.min(47, y)) * 64 + Math.max(0, Math.min(63, x))) * 4;
    image.data[i] = 255;
    return encodePng(image);
  }

  private bump(): void {
    this.color = [this.color[0] === 30 ? 80 : 30, 40, 90, 255];
  }

  private assertStarted(): void {
    if (!this.started) throw new Error("Memory surface is not started.");
  }
}
