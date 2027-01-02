import type { IncomingMessage, ServerResponse } from "node:http";
import type { ApprovalHandler } from "../agent/approval.js";
import type { ChatApprovalBroker } from "../integrations/messaging/chat-approval.js";
import { LiveViewTokenStore } from "../live/tokens.js";
import { handleLiveViewRequest } from "../live/http.js";
import { loadComputerUseConfig, type ComputerUseConfig } from "./config.js";
import { BrowserComputerSurface } from "./browser-surface.js";
import { ClickMemoryStore } from "./click-memory.js";
import { DesktopComputerSurface } from "./desktop.js";
import { parseLiveComputerCommand } from "./intent.js";
import { ComputerOwnerError, ComputerOwnerGate, ownerPrincipalsFromEnv } from "./owner.js";
import { ModelComputerPlanner, ScriptedComputerPlanner } from "./planner.js";
import { LiveComputerSession } from "./session.js";
import type { ComputerPlanner, ComputerSurface, LiveComputerSessionInfo } from "./types.js";
import type { ModelProvider, ModelRoute } from "../models/types.js";
import { createHash } from "node:crypto";

export interface LiveComputerRuntimeOptions {
  config?: ComputerUseConfig;
  owners?: ComputerOwnerGate;
  planner?: ComputerPlanner;
  surfaceFactory?: (kind: "browser" | "desktop") => ComputerSurface;
  approval?: ApprovalHandler;
  chatApprovals?: ChatApprovalBroker;
  provider?: ModelProvider;
  route?: ModelRoute;
  now?: () => number;
}

export interface LiveComputerChatInput {
  text: string;
  principalId: string;
  channelKey: string;
  userId: string;
  platform: string;
  announce: (text: string) => Promise<void>;
  announceImage?: (caption: string, bytes: Uint8Array, mimeType?: string) => Promise<void>;
}

export class LiveComputerRuntime {
  readonly config: ComputerUseConfig;
  readonly owners: ComputerOwnerGate;
  readonly tokens: LiveViewTokenStore;
  private readonly sessions = new Map<string, LiveComputerSession>();
  private readonly byChannel = new Map<string, string>();

  constructor(private readonly options: LiveComputerRuntimeOptions = {}) {
    this.config = options.config ?? loadComputerUseConfig();
    this.owners = options.owners ?? new ComputerOwnerGate(ownerPrincipalsFromEnv());
    this.tokens = new LiveViewTokenStore(this.config.liveViewTtlMs, options.now);
  }

  enabled(): boolean {
    return this.config.enabled;
  }

  getSession(id: string): LiveComputerSession | undefined {
    return this.sessions.get(id);
  }

  sessionForChannel(channelKey: string): LiveComputerSession | undefined {
    const id = this.byChannel.get(channelKey);
    return id ? this.sessions.get(id) : undefined;
  }

  async handleChat(input: LiveComputerChatInput): Promise<boolean> {
    if (!this.config.enabled) return false;
    const active = this.sessionForChannel(input.channelKey);
    const command = parseLiveComputerCommand(input.text, Boolean(active && active.status !== "completed" && active.status !== "stopped" && active.status !== "failed"));
    if (command.kind === "none") return false;
    if (!this.owners.isOwner(input.principalId)) {
      await input.announce("Live computer use, desktop control, and live view are limited to the owner.");
      return true;
    }
    if (command.kind === "stop") {
      if (!active) {
        await input.announce("No live computer-use session is running in this channel.");
        return true;
      }
      active.pause("paused");
      const url = this.issueLiveView(active, input.principalId, false);
      await input.announce("Paused. Watch the live view: " + url);
      return true;
    }
    if (command.kind === "takeover") {
      if (!active) {
        await input.announce("No live computer-use session is running in this channel.");
        return true;
      }
      active.pause("takeover");
      const url = this.issueLiveView(active, input.principalId, true);
      await input.announce("Takeover is active. Control the session here: " + url);
      return true;
    }
    if (command.kind === "steer") {
      active?.steer(command.text);
      await input.announce("Steering instruction received. Sofia will change course without restarting.");
      return true;
    }
    const session = await this.startSession({
      principalId: input.principalId,
      channelKey: input.channelKey,
      task: command.task,
      mode: command.kind === "guide" ? "guide" : "act",
      userId: input.userId,
      platform: input.platform,
      onGuideStep: input.announceImage,
    });
    const view = this.issueLiveView(session, input.principalId, false);
    await input.announce(
      (command.kind === "guide"
        ? "Guide mode: Sofia will mark the screen instead of acting."
        : "Live computer use started. Sofia is acting on the first step now.")
      + "\nWatch: " + view
      + "\nSend a new message to steer, /stop to pause, or /takeover to control.",
    );
    if (command.kind === "live" && input.announceImage) {
      const frame = await session.waitForFirstFrame();
      if (frame) {
        await input.announceImage("ภาพหน้าจอจริงจาก Sofia Computer Runtime · " + new Date(frame.capturedAt).toISOString(), frame.bytes, frame.mimeType);
      } else {
        await input.announce("ยังจับภาพหน้าจอแรกไม่ได้ค่ะ สถานะเซสชัน: " + session.status + (session.lastMessage ? " · " + session.lastMessage : ""));
      }
    }
    if (command.kind === "guide") {
      const done = await session.waitUntilSettled();
      if (done.lastMessage) await input.announce(done.lastMessage);
    }
    return true;
  }

  async startSession(input: {
    principalId: string;
    channelKey: string;
    task: string;
    mode: "act" | "guide";
    userId?: string;
    platform?: string;
    onGuideStep?: (caption: string, bytes: Uint8Array) => Promise<void>;
  }): Promise<LiveComputerSession> {
    this.owners.assertOwner(input.principalId);
    const existing = this.sessionForChannel(input.channelKey);
    if (existing && existing.status !== "completed" && existing.status !== "stopped" && existing.status !== "failed") {
      existing.steer(input.task);
      return existing;
    }
    const surface = this.createSurface(input.principalId);
    const planner = this.options.planner ?? this.defaultPlanner();
    const session = new LiveComputerSession({
      principalId: input.principalId,
      channelKey: input.channelKey,
      task: input.task,
      mode: input.mode,
      surface,
      planner,
      config: this.config,
      owners: this.owners,
      requestSafetyApproval: async (hit, action, current) => this.approveSafety(hit.toolName, action, current, input),
      ...(input.onGuideStep ? { onGuideStep: async (step) => input.onGuideStep?.(step.instruction, step.image) } : {}),
    });
    this.sessions.set(session.id, session);
    this.byChannel.set(input.channelKey, session.id);
    if (this.options.chatApprovals && input.userId && input.platform) {
      this.options.chatApprovals.bindTarget({
        platform: input.platform,
        userId: input.userId,
        channelId: input.channelKey.split(":").at(-1) ?? input.channelKey,
        principalId: input.principalId,
        jobId: session.id,
        brainRunId: session.id,
      });
    }
    session.start();
    return session;
  }

  issueLiveView(session: LiveComputerSession, principalId: string, takeover: boolean): string {
    this.owners.assertOwner(principalId);
    const grant = this.tokens.issue({ sessionId: session.id, principalId, takeover });
    const url = this.config.publicBaseUrl + "/live/" + grant.token;
    session.liveViewUrl = url;
    return url;
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    return handleLiveViewRequest(req, res, this);
  }

  info(sessionId: string): LiveComputerSessionInfo | undefined {
    return this.sessions.get(sessionId)?.info();
  }

  private createSurface(ownerId: string): ComputerSurface {
    if (this.options.surfaceFactory) return this.options.surfaceFactory(this.config.desktopEnabled ? "desktop" : "browser");
    if (this.config.desktopEnabled) return new DesktopComputerSurface(this.config);
    return new BrowserComputerSurface(this.config, undefined, new ClickMemoryStore(ownerId));
  }

  private defaultPlanner(): ComputerPlanner {
    if (this.options.provider && this.options.route) {
      return new ModelComputerPlanner(this.options.provider, this.options.route, () => this.config.batchSize);
    }
    return new ScriptedComputerPlanner([{ actions: [], done: true, say: "Live computer use needs a configured vision model." }]);
  }

  private async approveSafety(
    toolName: string,
    action: { type: string },
    session: LiveComputerSession,
    input: { principalId: string },
  ): Promise<boolean> {
    if (toolName === "computer.captcha") return false;
    const handler = this.options.approval ?? this.options.chatApprovals?.handler;
    if (!handler) return false;
    return handler({
      runId: session.id,
      principalId: input.principalId,
      toolName,
      input: { ...action },
      actionHash: createHash("sha256").update(JSON.stringify(action)).digest("hex"),
      risk: "high",
    });
  }
}

export { ComputerOwnerError };
