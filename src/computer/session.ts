import { createHash, randomUUID } from "node:crypto";
import { firstObviousAction } from "./actions.js";
import { executeActionBatch } from "./batch.js";
import type { ComputerUseConfig } from "./config.js";
import { changedFrame, treeDelta } from "./frame-diff.js";
import { guideStepsFromPlan } from "./guide.js";
import { ComputerMetricsTracker } from "./metrics.js";
import { ComputerOwnerGate } from "./owner.js";
import { detectBotWall, detectCaptcha, type SafetyHit } from "./safety.js";
import type {
  ComputerAction,
  ComputerFrame,
  ComputerObservation,
  ComputerPlanner,
  ComputerSurface,
  LiveComputerSessionInfo,
} from "./types.js";

export interface SessionApproval {
  (hit: SafetyHit, action: ComputerAction, session: LiveComputerSession): Promise<boolean>;
}

export interface LiveComputerSessionOptions {
  principalId: string;
  channelKey: string;
  task: string;
  mode: "act" | "guide";
  surface: ComputerSurface;
  planner: ComputerPlanner;
  config: ComputerUseConfig;
  owners: ComputerOwnerGate;
  requestSafetyApproval?: SessionApproval;
  onGuideStep?: (step: { instruction: string; image: Uint8Array }) => Promise<void>;
  onStatus?: (session: LiveComputerSession) => Promise<void> | void;
}

export class LiveComputerSession {
  readonly id = randomUUID();
  readonly metrics: ComputerMetricsTracker;
  status: LiveComputerSessionInfo["status"] = "running";
  lastMessage = "";
  liveViewUrl: string | undefined;
  private readonly steering: string[] = [];
  private readonly recoveryEvents: NonNullable<LiveComputerSessionInfo["recoveryEvents"]> = [];
  private lastFrame: ComputerFrame | undefined;
  private lastTree: string | undefined;
  private abort = new AbortController();
  private loop: Promise<void> | undefined;
  private pauseWaiters: Array<() => void> = [];
  latestFrame: ComputerFrame | undefined;

  constructor(private readonly options: LiveComputerSessionOptions) {
    this.metrics = new ComputerMetricsTracker(this.id, options.config.speed);
  }

  info(): LiveComputerSessionInfo {
    return {
      id: this.id,
      channelKey: this.options.channelKey,
      principalId: this.options.principalId,
      owner: this.options.owners.isOwner(this.options.principalId),
      task: this.options.task,
      mode: this.options.mode,
      status: this.status,
      ...(this.liveViewUrl ? { liveViewUrl: this.liveViewUrl } : {}),
      metrics: this.metrics.snapshot(),
      ...(this.recoveryEvents.length ? { recoveryEvents: [...this.recoveryEvents] } : {}),
      ...(this.lastMessage ? { lastMessage: this.lastMessage } : {}),
    };
  }

  start(): void {
    if (this.loop) return;
    this.loop = this.run().catch((error) => {
      this.status = "failed";
      this.lastMessage = error instanceof Error ? error.message : "Live computer use failed.";
    });
  }

  async waitUntilSettled(): Promise<LiveComputerSessionInfo> {
    await this.loop;
    return this.info();
  }

  steer(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.steering.push(trimmed);
    if (this.status === "paused" || this.status === "takeover") this.resume();
  }

  pause(status: "paused" | "takeover" = "paused"): void {
    if (this.status === "completed" || this.status === "failed" || this.status === "stopped") return;
    this.status = status;
    void this.options.onStatus?.(this);
  }

  resume(): void {
    if (this.status !== "paused" && this.status !== "takeover" && this.status !== "waiting_approval") return;
    this.status = "running";
    for (const waiter of this.pauseWaiters) waiter();
    this.pauseWaiters = [];
  }

  stop(): void {
    this.status = "stopped";
    this.abort.abort();
    this.resume();
  }

  async captureLatest(): Promise<ComputerFrame> {
    const frame = await this.options.surface.capture({
      maxWidth: this.options.config.frameMaxWidth,
      quality: this.options.config.jpegQuality,
    });
    this.latestFrame = frame;
    return frame;
  }

  async injectInput(action: ComputerAction): Promise<void> {
    this.options.owners.assertOwner(this.options.principalId);
    if (this.status !== "takeover") throw new Error("Takeover is not active.");
    await this.options.surface.execute(action);
    // Refresh the owner-visible frame synchronously after manual input so a tab
    // switch never leaves Live View showing the previously selected page.
    await this.captureLatest();
  }

  private async run(): Promise<void> {
    this.options.owners.assertOwner(this.options.principalId, "live computer use");
    await this.options.surface.start();
    const stopCast = await this.options.surface.startScreencast?.((frame) => {
      this.latestFrame = frame;
    });
    try {
      if (this.options.mode === "act") {
        const early = firstObviousAction(this.options.task);
        if (early) {
          await executeActionBatch(this.options.surface, [early], this.options.task, {
            verifyEachAction: this.options.config.verifyEachAction,
            requestSafetyApproval: this.approvalFn(),
            signal: this.abort.signal,
          });
          this.metrics.steps += 1;
        }
      }

      let consecutiveEmptyPlans = 0;
      let consecutivePlannerFailures = 0;
      let recoveryAttempts = 0;
      const repeatedActionFailures = new Map<string, number>();
      while (!this.abort.signal.aborted && this.metrics.steps < this.options.config.maxSteps) {
        await this.waitIfPaused();
        if (this.abort.signal.aborted) break;
        const observation = await this.observe();
        const pageEvidence = (observation.title ?? "") + "\n" + observation.tree;
        if (detectCaptcha(pageEvidence)) {
          this.status = "takeover";
          this.lastMessage = "เว็บไซต์กำลังขอ CAPTCHA หรือยืนยันว่าเป็นมนุษย์ค่ะ Sofia จะไม่แก้หรือหลบ CAPTCHA แทน แต่เปิดโหมด takeover ให้เจ้าของยืนยันบนหน้าเว็บได้ค่ะ เมื่อเสร็จแล้วส่งคำสั่งต่อเพื่อให้ Sofia ทำงานต่อ";
          await this.options.onStatus?.(this);
          await this.waitIfPaused();
          continue;
        }
        if (detectBotWall(pageEvidence)) {
          this.status = "takeover";
          this.lastMessage = "เว็บไซต์กำลังตรวจสอบหรือบล็อกการเข้าถึงด้วยระบบป้องกันบอต (เช่น Cloudflare) ค่ะ Sofia จะไม่หลบระบบนี้ เปิดโหมด takeover ให้เจ้าของตรวจสอบหรือยืนยันบนหน้าเว็บเอง แล้วส่งคำสั่งต่อเพื่อให้ Sofia ทำงานต่อได้ค่ะ";
          await this.options.onStatus?.(this);
          await this.waitIfPaused();
          continue;
        }
        const steering = this.steering.splice(0, this.steering.length);
        let plan: Awaited<ReturnType<ComputerPlanner["plan"]>>;
        try {
          plan = await this.options.planner.plan({
            task: this.options.task,
            steering,
            observation,
            speed: this.options.config.speed,
            mode: this.options.mode,
            signal: this.abort.signal,
          });
          this.metrics.modelCalls += 1;
          consecutivePlannerFailures = 0;
        } catch (error) {
          this.metrics.modelCalls += 1;
          consecutivePlannerFailures += 1;
          const message = error instanceof Error ? error.message : String(error);
          const category = /json|parse|schema|format|response/i.test(message)
            ? "invalid_model_output"
            : /timeout|network|fetch|provider|rate.?limit/i.test(message)
              ? "transient_model_failure"
              : "planner_failure";
          recoveryAttempts += 1;
          const stopped = consecutivePlannerFailures >= 2 || recoveryAttempts > 8;
          this.recordRecovery({ category, actionFingerprint: "planner", evidenceFingerprint: this.evidenceFingerprint(observation), strategy: "fresh_observation_and_bounded_replan", outcome: stopped ? "stopped" : "replanned" });
          this.lastMessage = "Sofia กำลังวิเคราะห์ข้อผิดพลาดของโมเดลและขอแผนใหม่ค่ะ";
          if (stopped) {
            this.status = "failed";
            this.lastMessage = "Sofia ขอแผนใหม่แล้วแต่โมเดลยังล้มเหลวซ้ำ จึงหยุดอย่างปลอดภัยค่ะ: " + message.slice(0, 500);
            break;
          }
          this.steering.push(
            "RECOVERY: Previous planner call failed (" + category + "): " + message.slice(0, 800) +
            ". Re-read the latest screenshot and DOM observation. Return exactly one valid JSON action plan using the required schema. Do not repeat any action unless fresh evidence confirms it is still appropriate."
          );
          await this.options.onStatus?.(this);
          continue;
        }
        if (plan.say) this.lastMessage = plan.say;

        if (this.options.mode === "guide") {
          const frame = observation.frame ?? await this.capturePngFallback();
          const steps = guideStepsFromPlan(frame.mimeType === "image/png" ? frame : await this.capturePngFallback(), plan);
          for (const step of steps) await this.options.onGuideStep?.(step);
          this.status = "completed";
          break;
        }

        if (plan.actions.length === 0) {
          if (plan.done) {
            this.status = "completed";
            break;
          }
          consecutiveEmptyPlans += 1;
          if (consecutiveEmptyPlans >= 3) {
            this.status = "failed";
            this.lastMessage = "Sofia ไม่ได้รับแผนการกระทำที่ใช้งานได้ติดต่อกัน 3 ครั้ง จึงหยุดเพื่อป้องกันงานวนซ้ำค่ะ";
            break;
          }
          continue;
        }
        consecutiveEmptyPlans = 0;

        const batch = plan.actions.slice(0, this.options.config.batchSize);
        const executed = await executeActionBatch(this.options.surface, batch, observation.tree + "\n" + this.options.task, {
          verifyEachAction: this.options.config.verifyEachAction,
          requestSafetyApproval: this.approvalFn(),
          signal: this.abort.signal,
        });
        this.metrics.steps += executed.results.length;
        const failedAction = executed.results.find((item) => !item.ok || !item.verified);
        if (failedAction) {
          recoveryAttempts += 1;
          const actionKey = createHash("sha256").update(JSON.stringify(failedAction.action)).digest("hex");
          const attempts = (repeatedActionFailures.get(actionKey) ?? 0) + 1;
          repeatedActionFailures.set(actionKey, attempts);
          const detail = failedAction.detail.slice(0, 800);
          const kind = /not found|no element|strict mode|detached|not attached|selector/i.test(detail)
            ? "stale_or_missing_element"
            : /timeout|navigation|target closed|disconnected/i.test(detail)
              ? "page_transition_or_timeout"
              : /permission|denied|approval|captcha|bot/i.test(detail)
                ? "permission_or_safety_boundary"
                : "action_or_verification_failure";
          const stopped = kind === "permission_or_safety_boundary" || attempts >= 3 || recoveryAttempts > 8;
          this.recordRecovery({ category: kind, actionFingerprint: actionKey.slice(0, 16), evidenceFingerprint: this.evidenceFingerprint(observation), strategy: kind === "stale_or_missing_element" ? "refresh_dom_and_relocate_target" : kind === "page_transition_or_timeout" ? "wait_then_reobserve" : kind === "permission_or_safety_boundary" ? "stop_at_safety_boundary" : "reobserve_and_choose_alternative", outcome: stopped ? "stopped" : "replanned" });
          this.steering.push(
            "RECOVERY: The previous action failed (" + kind + ", attempt " + attempts + "): " + detail +
            ". Do not repeat the same action blindly. Take a fresh screenshot and DOM observation, identify the intended control again, prefer a unique visible role/name or stable selector, and choose a different recovery action. If the state may already have changed, verify it before acting. If the failure is permission/safety related, stop rather than bypassing it."
          );
          if (stopped) {
            this.status = "failed";
            this.lastMessage = "Sofia พบความล้มเหลวซ้ำกับการกระทำเดิม 3 ครั้ง จึงหยุดเพื่อป้องกันการคลิกผิดหรือทำซ้ำค่ะ";
            break;
          }
        }
        this.metrics.verifications += executed.results.filter((item) => item.verified).length;
        if (executed.captchaBlocked) {
          this.status = "paused";
          this.lastMessage = "CAPTCHA detected. Sofia will not solve CAPTCHAs.";
          await this.options.onStatus?.(this);
          continue;
        }
        if (executed.pausedForSafety) {
          this.status = "paused";
          this.lastMessage = executed.pausedForSafety.reason;
          await this.options.onStatus?.(this);
          break;
        }
        if (executed.unexpected) this.metrics.unexpectedStates += 1;
        if (plan.done && !executed.unexpected) {
          this.status = "completed";
          break;
        }
      }
      if (this.status === "running") this.status = "completed";
    } finally {
      await stopCast?.();
      this.metrics.log();
      await this.options.onStatus?.(this);
    }
  }

  private evidenceFingerprint(observation: ComputerObservation): string {
    // Hash evidence rather than retaining page text, URLs, or user-entered values.
    return createHash("sha256")
      .update((observation.title ?? "") + "\n" + observation.tree)
      .digest("hex")
      .slice(0, 16);
  }

  private recordRecovery(event: {
    category: string;
    actionFingerprint: string;
    evidenceFingerprint: string;
    strategy: string;
    outcome: "replanned" | "stopped";
  }): void {
    this.recoveryEvents.push({
      ...event,
      at: new Date().toISOString(),
      attempt: this.recoveryEvents.length + 1,
    });
    if (this.recoveryEvents.length > 24) this.recoveryEvents.splice(0, this.recoveryEvents.length - 24);
  }

  private approvalFn() {
    return async (hit: SafetyHit, action: ComputerAction) => {
      this.status = "waiting_approval";
      await this.options.onStatus?.(this);
      const approved = this.options.requestSafetyApproval
        ? await this.options.requestSafetyApproval(hit, action, this)
        : false;
      this.status = "running";
      return approved;
    };
  }

  private async observe(): Promise<ComputerObservation> {
    // Screencast callbacks are best-effort and may lag behind navigation or scrolling.
    const frame = await this.options.surface.capture({
      maxWidth: this.options.config.frameMaxWidth,
      quality: this.options.config.jpegQuality,
    });
    this.latestFrame = frame;
    const changed = changedFrame(this.lastFrame, frame);
    if (changed) {
      this.metrics.framesSent += 1;
      this.lastFrame = frame;
    } else {
      this.metrics.framesSkipped += 1;
    }
    const tree = await this.options.surface.observeTree();
    const delta = treeDelta(this.lastTree, tree.tree);
    this.lastTree = tree.tree;
    return {
      ...(tree.url ? { url: tree.url } : {}),
      ...(tree.title ? { title: tree.title } : {}),
      tree: tree.tree,
      treeDelta: delta,
      ...(changed ? { frame: changed } : this.lastFrame ? { frame: this.lastFrame } : {}),
      frameChanged: Boolean(changed),
    };
  }

  private async capturePngFallback(): Promise<ComputerFrame> {
    const maybePng = this.options.surface as ComputerSurface & { capturePng?: () => Promise<ComputerFrame> };
    if (maybePng.capturePng) return maybePng.capturePng();
    return this.options.surface.capture();
  }

  private async waitIfPaused(): Promise<void> {
    while (this.status === "paused" || this.status === "takeover" || this.status === "waiting_approval") {
      if (this.abort.signal.aborted) return;
      await new Promise<void>((resolve) => this.pauseWaiters.push(resolve));
    }
  }
}
