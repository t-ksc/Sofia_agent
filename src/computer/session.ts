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


interface ComputerFailureDiagnosis {
  category: string;
  strategy: string;
  confidence: "high" | "medium";
  reason: string;
  instruction: string;
}

export function diagnoseComputerFailure(
  detail: string,
  action: ComputerAction,
  observation: ComputerObservation,
  task: string,
): ComputerFailureDiagnosis {
  const value = detail.toLowerCase();
  const actionHasSelector = "selector" in action && Boolean(action.selector);
  if (/permission|forbidden|access denied|approval required|captcha|bot.?check|security challenge/.test(value)) {
    return { category: "permission_or_safety_boundary", strategy: "stop_at_safety_boundary", confidence: "high", reason: "The action encountered an authorization or security boundary.", instruction: "Stop automated interaction and request authorized owner takeover; do not bypass the boundary." };
  }
  if (/provider|model|429|rate.?limit|503|502|504|upstream|connection reset|econn|service unavailable/.test(value)) {
    return { category: "provider_outage", strategy: "backoff_and_switch_provider_or_model", confidence: "high", reason: "The failure indicates an unavailable or overloaded provider.", instruction: "Do not change the page target. Back off with a bounded delay, preserve task state, then use an already configured alternate provider/model if available; otherwise report temporary unavailability." };
  }
  if (/selector|strict mode|no element|not found|detached|not attached|element is not visible/.test(value) || actionHasSelector && /target|element/.test(value)) {
    return { category: "selector_mismatch", strategy: "refresh_dom_and_resolve_semantic_target", confidence: "high", reason: "The requested selector or element no longer resolves reliably.", instruction: "Refresh the DOM, locate the intended control by visible role and accessible name, check uniqueness and visibility, then use a newly grounded selector or coordinates from the current screenshot." };
  }
  if (/navigation|page changed|url changed|target closed|disconnected|execution context|frame was detached|document replaced/.test(value)) {
    return { category: "page_changed", strategy: "wait_for_stable_page_and_reobserve", confidence: "high", reason: "The document, frame, or browser target changed during the action.", instruction: "Wait for navigation or rendering to settle, capture a fresh URL/title/DOM/screenshot, then remap the next action to the new page state." };
  }
  if (/tool unavailable|unknown tool|tool.*not found|unsupported action|not implemented|transport|protocol/.test(value)) {
    return { category: "tool_failure", strategy: "switch_tool_or_reinitialize_surface", confidence: "medium", reason: "The requested computer tool or transport appears unavailable.", instruction: "Check tool capability and surface health, reinitialize the surface once if needed, then choose a supported equivalent tool; do not repeat an unsupported call." };
  }
  if (/verified|verification|unexpected|did not|not achieved|wrong page|wrong result|goal/.test(value)) {
    return { category: "goal_mismatch", strategy: "compare_observed_state_with_acceptance_goal", confidence: "medium", reason: "The action may have executed, but available evidence does not establish the requested outcome.", instruction: "Compare the current page state against the user's task outcome, identify the missing acceptance condition, and plan a minimal corrective action rather than repeating the previous click." };
  }
  const taskHint = task.slice(0, 160);
  return { category: "action_or_verification_failure", strategy: "reobserve_and_select_best_alternative", confidence: "medium", reason: "The error does not uniquely identify a subsystem; use fresh evidence and task intent to disambiguate.", instruction: "Inspect the current page and tool health, determine whether the control moved, the page transitioned, the tool failed, or the target outcome is absent; then choose the matching recovery path for task: " + taskHint };
}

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

  async waitForFirstFrame(timeoutMs = 12_000): Promise<ComputerFrame | undefined> {
    const deadline = Date.now() + timeoutMs;
    while (!this.latestFrame && this.status === "running" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return this.latestFrame;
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
      let goalVerificationPending = false;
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
          const providerOutage = /provider|429|rate.?limit|502|503|504|upstream|econn|service unavailable|network|fetch timeout/i.test(message);
          const invalidOutput = /json|parse|schema|format|provider_invalid_response|malformed response/i.test(message);
          const category = providerOutage
            ? "provider_outage"
            : invalidOutput
              ? "invalid_model_output"
              : "planner_failure";
          const strategy = providerOutage
            ? "bounded_backoff_then_configured_provider_fallback"
            : invalidOutput
              ? "repair_output_schema_and_replan"
              : "refresh_observation_and_replan";
          recoveryAttempts += 1;
          const stopped = consecutivePlannerFailures >= 2 || recoveryAttempts > 8;
          this.recordRecovery({ category, actionFingerprint: "planner", evidenceFingerprint: this.evidenceFingerprint(observation), strategy, outcome: stopped ? "stopped" : "replanned" });
          this.lastMessage = providerOutage
            ? "Sofia พบผู้ให้บริการโมเดลขัดข้อง กำลังลองช่องทางสำรองที่ตั้งค่าไว้ค่ะ"
            : invalidOutput
              ? "Sofia พบผลลัพธ์จากโมเดลผิดรูปแบบ กำลังแก้ schema และขอแผนใหม่ค่ะ"
              : "Sofia กำลังวิเคราะห์ข้อผิดพลาดของตัววางแผนและขอแผนใหม่ค่ะ";
          if (stopped) {
            this.status = "failed";
            this.lastMessage = "Sofia ขอแผนใหม่แล้วแต่โมเดลยังล้มเหลวซ้ำ จึงหยุดอย่างปลอดภัยค่ะ: " + message.slice(0, 500);
            break;
          }
          this.steering.push(
            "PLANNER RECOVERY: " + JSON.stringify({ category, strategy, attempt: consecutivePlannerFailures }) + ": " + message.slice(0, 800) +
            (providerOutage
              ? ". Apply bounded backoff. If an already configured alternate provider/model is available, switch to it without changing the user's task; otherwise stop and report provider unavailability. Never invent credentials or provider settings."
              : invalidOutput
                ? ". Rebuild the response strictly to the required planner schema, validate action fields and enum values, then replan from the latest observation."
                : ". Re-read the latest screenshot and DOM, inspect planner/tool availability, and return exactly one valid JSON action plan. Do not repeat an action without fresh evidence.")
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
            if (goalVerificationPending) {
              this.recordRecovery({
                category: "goal_verification",
                actionFingerprint: "task-goal",
                evidenceFingerprint: this.evidenceFingerprint(observation),
                strategy: "fresh_observation_matches_task",
                outcome: "verified",
              });
              this.status = "completed";
              this.lastMessage = plan.say || "ตรวจสอบสถานะล่าสุดแล้ว และยืนยันว่าเป้าหมายสำเร็จค่ะ";
              break;
            }
            goalVerificationPending = true;
            this.steering.push(
              "GOAL VERIFICATION REQUIRED: The previous plan claimed the task was done. Independently inspect this fresh screenshot, URL, and DOM against the user's original task. If every requested outcome is visibly satisfied, return { actions: [], done: true }. If not, return the smallest safe corrective action plan and do not claim completion."
            );
            continue;
          }
          goalVerificationPending = false;
          consecutiveEmptyPlans += 1;
          if (consecutiveEmptyPlans >= 3) {
            this.status = "failed";
            this.lastMessage = "Sofia ไม่ได้รับแผนการกระทำที่ใช้งานได้ติดต่อกัน 3 ครั้ง จึงหยุดเพื่อป้องกันงานวนซ้ำค่ะ";
            break;
          }
          continue;
        }
        consecutiveEmptyPlans = 0;
        // A corrective action invalidates any earlier completion claim.
        goalVerificationPending = false;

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
          const diagnosis = diagnoseComputerFailure(detail, failedAction.action, observation, this.options.task);
          const kind = diagnosis.category;
          const stopped = kind === "permission_or_safety_boundary" || attempts >= 3 || recoveryAttempts > 8;
          this.recordRecovery({ category: kind, actionFingerprint: actionKey.slice(0, 16), evidenceFingerprint: this.evidenceFingerprint(observation), strategy: diagnosis.strategy, outcome: stopped ? "stopped" : "replanned" });
          this.steering.push(
            "RECOVERY DIAGNOSIS: " + JSON.stringify({ category: kind, confidence: diagnosis.confidence, reason: diagnosis.reason, attempt: attempts, action: failedAction.action.type }) +
            ". RECOVERY PLAN: " + diagnosis.instruction +
            " Re-observe the current screenshot and DOM before acting. Never replay the failed action without new evidence. Verify the user's actual goal, not merely that an action was issued. Stop at permission or security boundaries."
          );
          if (stopped) {
            this.status = "failed";
            this.lastMessage = kind === "permission_or_safety_boundary"
              ? "Sofia หยุดที่ขอบเขตสิทธิ์หรือความปลอดภัยค่ะ"
              : "Sofia จำกัดการกู้คืนเมื่อพบความล้มเหลวซ้ำ เพื่อป้องกันการกระทำผิดเป้าหมายค่ะ";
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
          goalVerificationPending = true;
          this.steering.push(
            "GOAL VERIFICATION REQUIRED: Actions have finished, but completion is not yet confirmed. Re-observe the page on the next turn and compare the actual state with the user's original goal. Only return done after the requested outcome is evidenced; otherwise plan a minimal correction."
          );
        }
      }
      if (this.status === "running") {
        this.status = "failed";
        this.lastMessage = "Sofia ใช้งานครบจำนวนขั้นตอนที่กำหนดแล้ว แต่ยังไม่มีหลักฐานยืนยันว่าเป้าหมายสำเร็จค่ะ";
      }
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
    outcome: "replanned" | "stopped" | "verified";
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
