import { fenceUntrustedOutput } from "../security/untrusted.js";
import { EVIDENCE_MAX_CHARS, compactEvidenceText } from "./evidence-compact.js";
import { browserScreenshotStore } from "../browser/screenshot-store.js";
import { isBlankPng } from "../browser/png-blank.js";
import { isSparsePageText, isVisualTask } from "../browser/challenge.js";
import { createHash, randomUUID } from "node:crypto";
import {
  DEFAULT_BRAIN_MODEL_CALLS,
  DEFAULT_BRAIN_TIMEOUT_MS,
  DEFAULT_CONTEXT_TOKENS,
  UNLIMITED_TOKENS,
} from "./inference-limits.js";
import { isPolicyBlockedFailure, userFacingBrainFailure } from "./user-facing-error.js";
import {
  isBrowserNavigationCall,
  isBrowserSessionSetupCall,
  isHighRiskBrowserCall,
  isIdempotentRetryableCall,
  isSearchSubmitBrowserCall,
  navigationObserveAccepts,
} from "./tool-retry.js";
import {
  interpolateStepInputs,
  looksLikeUnresolvedStepReference,
  restoreStepOutputsFromObservations,
  STEP_OUTPUT_REFERENCE_SYNTAX,
} from "./step-output.js";
import { isCodingTask, isProjectVerificationTool } from "./task-kind.js";
import { hasFormSubmissionConfirmation, isFormSubmissionBrowserCall } from "./form-submission-evidence.js";
import { chooseFinalAnswer, fallbackAnswerFromObservations, prefersThai } from "./action-answer.js";
import { isBlockedObservationPreview } from "../browser/challenge.js";
import { fallbackSearchUrls, isSearchTask } from "../browser/search-fallback.js";
import { presentSofiaReply, sofiaPersonaInstructions } from "../persona/sofia-persona.js";
import { logSofia } from "./runtime-log.js";
import type { ChatImage } from "../models/types.js";
import { VISION_UNAVAILABLE_MESSAGE } from "../media/types.js";

function isDefinitiveBrowserToolFailure(tool: string, message: string): boolean {
  if (!tool.startsWith("browser.")) return false;
  return /requires pageId|requires a non-empty selector|Unknown browser page|strict mode violation|requires query or text|requires text/i.test(message);
}

import {
  digest,
  parsePlan,
  parseUnderstanding,
  planFingerprint,
  topologicalOrder,
} from "./planner.js";

import { runVerification } from "./verification.js";
import { executeGraph } from "./graph-engine.js";
import { diagnosisFromFailure, failureEvidenceFromVerification, preferredStrategy } from "./failure-analysis.js";
import { compactSkillContext, matchSkills } from "./skills.js";
import type { LearnedSkillCandidate, SkillLedger } from "./learning.js";
import { compactProjectContext, type ProjectContext } from "./project-context.js";
import { isSubagentToolAllowed, roleForTask, subagentToolCatalog, type SubagentRuntime, type SubagentResult } from "./subagents.js";
import { ExecutionTrace, type ExecutionTraceEntry } from "./execution-trace.js";
import type { BrainRunSnapshot } from "./run-state.js";
import type { RepositoryMap } from "./repository-intelligence.js";
import { compactRepositoryMap } from "./repository-intelligence.js";
import { reviewCodeChange } from "../review/code-review.js";
import type { RunStore } from "./run-store.js";
import type { ProjectMemoryEntry, ProjectMemoryStore } from "./project-memory.js";
import type { EvolutionEngine } from "./evolution.js";

import type {
  AcceptanceCriterion,
  BrainEvent,
  BrainLimits,
  BrainReasoner,
  BrainState,
  CompletionReport,
  Diagnosis,
  ExecutionPlan,
  FailureCategory,
  Observation,
  Strategy,
  TaskUnderstanding,
  ToolCall,
  ToolGateway,
  ToolResult,
  VerificationResult,
} from "./types.js";

const DEFAULT_LIMITS: BrainLimits = {
  maxSteps: 40,
  maxToolCalls: 200,
  maxReplans: 16,
  maxModelCalls: DEFAULT_BRAIN_MODEL_CALLS,
  maxTokens: UNLIMITED_TOKENS,
  maxContextTokens: DEFAULT_CONTEXT_TOKENS,
  maxOutputTokens: 0,
  timeoutMs: DEFAULT_BRAIN_TIMEOUT_MS,
};

const TRANSITIONS: Record<BrainState, readonly BrainState[]> = {
  idle: ["understanding"],
  understanding: ["planning", "responding"],
  planning: ["executing"],
  responding: ["completed"],
  executing: ["observing", "waiting_approval", "diagnosing"],
  observing: ["executing", "verifying", "diagnosing"],
  verifying: ["waiting_approval", "diagnosing", "completed"],
  diagnosing: ["replanning"],
  replanning: ["executing"],
  waiting_approval: ["executing", "verifying"],
  completed: [],
  failed: [],
  cancelled: [],
};

const TERMINAL = new Set<BrainState>(["completed", "failed", "cancelled"]);

class Stop extends Error {}

class RecoverableFailure extends Error {
  constructor(
    readonly category: FailureCategory,
    message: string,
    /** True when the step may be retried or the adapter reported a definitive failure. */
    readonly retrySafe = false,
    readonly outcome?: "completed" | "failed" | "not_started" | "safe_to_retry" | "uncertain",
  ) {
    super(message);
    this.name = "RecoverableFailure";
  }
}

interface Dependencies {
  reasoner: BrainReasoner;
  tools: ToolGateway;
  allowShell?: boolean;
  allowNetwork?: boolean;
  onEvent?: (event: BrainEvent) => void;
  skillLedger?: SkillLedger;
  onSkillCandidate?: (candidate: LearnedSkillCandidate, runId: string, principalId?: string) => Promise<boolean>;
  projectContext?: ProjectContext;
  projectContextLoader?: () => Promise<ProjectContext>;
  repositoryMap?: RepositoryMap;
  repositoryMapLoader?: (task: string) => Promise<RepositoryMap>;
  subagents?: SubagentRuntime;
  onRunSnapshot?: (snapshot: BrainRunSnapshot) => void | Promise<void>;
  runStore?: RunStore;
  projectMemory?: ProjectMemoryStore;
  evolution?: EvolutionEngine;
  /** Run-scoped resources (browser contexts, proxies) are always disposed after terminal completion. */
  onFinally?: () => Promise<void>;
}

export interface BrainRunInput {
  task: string;
  /** Optional configured model route; omitted/auto lets the gateway choose. */
  modelRouteId?: string;
  /** Prior conversation/project context; always passed to the model as untrusted reference data. */
  context?: string;
  principalId?: string;
  understanding?: unknown;
  plan?: unknown;
  acceptanceCriteria?: AcceptanceCriterion[];
  signal?: AbortSignal;
  rollbackOnFailure?: boolean;
  resume?: BrainRunSnapshot;
  /** User-supplied chat images for vision-capable understand/plan/respond. */
  images?: ChatImage[];
}

export interface BrainRunOptions {
  dependencies: Dependencies;
  limits?: Partial<BrainLimits>;
}

function abortable<T>(
  signal: AbortSignal,
  operation: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted();

  return new Promise<T>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener("abort", aborted);
    };

    const aborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal.reason ?? new Error("Aborted"));
    };

    signal.addEventListener("abort", aborted, { once: true });

    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          signal.aborted
            ? reject(signal.reason ?? new Error("Aborted"))
            : resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failureCategory(error: unknown): FailureCategory {
  if (error instanceof RecoverableFailure) return error.category;

  const message = errorMessage(error).toLowerCase();

  if (message.includes("syntax")) return "syntax_error";
  if (message.includes("type error") || message.includes("typescript")) {
    return "type_error";
  }
  if (message.includes("permission") || message.includes("denied")) {
    return "permission_error";
  }
  if (message.includes("network") || message.includes("fetch") || message.includes("timeout")) {
    return "network_error";
  }
  if (message.includes("dependency") || message.includes("module not found")) {
    return "dependency_error";
  }
  if (message.includes("runtime")) return "runtime_error";
  if (message.includes("tool")) return "tool_error";
  if (message.includes("environment")) return "environment_error";

  return "unknown";
}

function preview(value: unknown, max = EVIDENCE_MAX_CHARS): {
  text: string;
  truncated: boolean;
} {
  let text: string;

  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }

  text ??= String(value);
  if (/"imageBase64"\s*:/.test(text) || (value && typeof value === "object" && value !== null && "imageBase64" in (value as Record<string, unknown>))) {
    text = text.replace(/"imageBase64"\s*:\s*"[^"]*"/g, '"screenshotCaptured":true');
  }

  // Smart compaction instead of a blind head-cut: JSON keeps its fields and values.
  return compactEvidenceText(text, max);
}

function ensureString(value: unknown, label: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Stop(`Invalid ${label}`);
  }
  return value;
}

function explicitlyRequestsAction(task: string): boolean {
  // A model classification alone must never turn an explicit side-effect,
  // repository, browsing, or external-service request into a no-tool reply.
  const english = /\b(fix|edit|modify|write|create|build|implement|run|execute|deploy|commit|push|install|delete|remove|send|book|purchase|open a pr|pull request|test|lint|typecheck|search the web|browse|visit the site)\b/i;
  const thai = /(แก้(โค้ด|ไฟล์|ระบบ|บั๊ก|โปรเจกต์)|สร้าง(ไฟล์|โปรเจกต์|branch|pr)|รัน(คำสั่ง|เทสต์|ทดสอบ)|ดีพลอย|ติดตั้ง|ลบ(ไฟล์|ข้อมูล)|ส่ง(ข้อความ|อีเมล)|จอง|ค้นหาเว็บ|ค้นข้อมูลล่าสุด|เปิดเว็บ|เข้าเว็บ|ทดสอบโค้ด|ตรวจสอบ(โค้ด|repository|repo))/i;
  return english.test(task) || thai.test(task);
}

function priorReferenceContext(context?: string): { trust: "untrusted_reference_data"; content: string } | undefined {
  if (typeof context !== "string" || !context.trim()) return undefined;
  return {
    trust: "untrusted_reference_data",
    content: fenceUntrustedOutput("prior_context", context, { maxChars: 12_000 }).text,
  };
}

export class SofiaBrain {
  readonly runId = randomUUID();

  private state: BrainState = "idle";
  private started = false;
  private signal!: AbortSignal;
  private pauseRunTimeout?: () => void;
  private resumeRunTimeout?: () => void;
  private readonly limits: BrainLimits;
  private readonly trace = new ExecutionTrace();

  private readonly usage = {
    steps: 0,
    toolCalls: 0,
    modelCalls: 0,
    reservedOrUsedTokens: 0,
    replans: 0,
  };

  private observations: Observation[] = [];
  private readonly stepOutputs = new Map<string, unknown>();
  private lastBrowserUrl: string | undefined;
  private activeTask = "";
  private activeContext: string | undefined;
  private userImages: ChatImage[] = [];
  private activeUnderstanding?: TaskUnderstanding;
  private readonly evidenceIndex: string[] = [];
  private readonly diagnoses: Diagnosis[] = [];
  private readonly decisions: Array<{ strategy: Strategy; reason: string }> = [];
  private projectContext?: ProjectContext;
  private repositoryMap?: RepositoryMap;
  private projectContextLoaded = false;
  private projectMemory: ProjectMemoryEntry[] = [];
  private projectMemoryLoaded = false;
  private readonly selectedSkillIds = new Set<string>();
  private activeSkillId?: string;
  private pendingToolRecovery?: { fingerprint: string; strategy: string };

  constructor(
    private readonly dependencies: Dependencies,
    limits: Partial<BrainLimits> = {},
  ) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };

    for (const [key, value] of Object.entries(this.limits)) {
      const minimum = key === "maxReplans" || key === "maxOutputTokens" ? 0 : 1;
      if (!Number.isSafeInteger(value) || value < minimum) {
        throw new Error(`Invalid limit: ${key}`);
      }
    }

    if (this.limits.maxOutputTokens > 0 && this.limits.maxOutputTokens >= this.limits.maxContextTokens) {
      throw new Error("Output budget must be below context capacity");
    }
  }

  private emit(event: Omit<BrainEvent, "runId">): void {
    const fullEvent = { ...event, runId: this.runId };
    this.trace.append(fullEvent);
    try {
      this.dependencies.onEvent?.(fullEvent);
    } catch {
      // Telemetry must never alter execution semantics.
    }
  }

  getExecutionTrace(): ExecutionTraceEntry[] {
    return this.trace.snapshot();
  }

  getRunSnapshot(): BrainRunSnapshot | undefined {
    return this.latestRunSnapshot;
  }

  private latestRunSnapshot?: BrainRunSnapshot;

  private async saveRunSnapshot(snapshot: BrainRunSnapshot): Promise<void> {
    this.latestRunSnapshot = snapshot;
    this.emit({ type: "brain.run.checkpointed" });

    // The job callback is the primary durable boundary when present: it can
    // persist an embedded fallback snapshot even if the dedicated RunStore fails.
    // Never proceed with a side effect when every configured durable sink failed.
    if (this.dependencies.onRunSnapshot) {
      await this.dependencies.onRunSnapshot(snapshot);
      try {
        await this.dependencies.runStore?.save(snapshot);
      } catch {
        // The primary callback has already confirmed its durable job-state write.
      }
      return;
    }

    await this.dependencies.runStore?.save(snapshot);
  }

  private move(next: BrainState): void {
    if (TERMINAL.has(this.state)) {
      throw new Stop("Cannot leave a terminal state");
    }

    const isFailureExit = next === "failed" || next === "cancelled";

    if (!isFailureExit && !TRANSITIONS[this.state].includes(next)) {
      throw new Stop(`Invalid transition: ${this.state} -> ${next}`);
    }

    this.state = next;
    this.emit({ type: "brain.state.changed", state: next });
  }

  private wait<T>(operation: () => Promise<T>): Promise<T> {
    return abortable(this.signal, operation);
  }

  private async io<T>(operation: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();

    if (this.usage.toolCalls >= this.limits.maxToolCalls) {
      throw new Stop("Tool-call budget exhausted");
    }

    this.usage.toolCalls += 1;
    return this.wait(operation);
  }

  private async infer(
    phase: "understand" | "respond" | "plan" | "replan" | "subagent",
    payload: Record<string, unknown>,
    options: { images?: Array<{ mediaType: string; base64: string }>; maxOutputTokens?: number } = {},
  ): Promise<unknown> {
    if (this.usage.modelCalls >= this.limits.maxModelCalls) {
      throw new Stop("Model-call budget exhausted");
    }

    const recent = this.observations.slice(-12);
    if (phase !== "understand" && phase !== "respond" && !this.projectContextLoaded) {
      this.projectContextLoaded = true;
      if (this.dependencies.projectContextLoader) this.projectContext = await this.wait(this.dependencies.projectContextLoader);
      else this.projectContext = this.dependencies.projectContext;
      if (this.dependencies.projectMemory && this.projectContext) {
        const instructionFiles = new Set(["SOFIA.md", "Sofia.md", "AGENTS.md", "CLAUDE.md"]);
        for (const file of this.projectContext.files) {
          if (!instructionFiles.has(file.path)) continue;
          const now = new Date().toISOString();
          const id = "convention:" + this.projectContext.root + ":" + file.path;
          const entry: ProjectMemoryEntry = { id, project: this.projectContext.root, kind: "convention", content: file.content.slice(0, 4000), source: file.path, confidence: 0.95, createdAt: now, updatedAt: now, uses: 0 };
          try { await this.wait(() => this.dependencies.projectMemory!.save(entry)); }
          catch { /* Memory persistence is best-effort. */ }
        }
      }
    }

    if (phase !== "understand" && phase !== "respond" && !this.projectMemoryLoaded && this.dependencies.projectMemory) {
      this.projectMemoryLoaded = true;
      // Search task intent instead of serialized tool catalogs or internal keys.
      // Keep the query bounded so retrieval remains predictable for large tasks.
      const memoryQuery = [
        payload.task,
        payload.objective,
        payload.reason,
        payload.successCriteria,
        payload.constraints,
      ].map((value) =>
        typeof value === "string"
          ? value
          : Array.isArray(value)
            ? value.filter((item) => typeof item === "string").join(" ")
            : "",
      ).filter(Boolean).join("\n").slice(0, 4000);
      try {
        this.projectMemory = await this.wait(() => this.dependencies.projectMemory!.find(memoryQuery));
      } catch {
        // Preserve compatibility with stores whose search backend is temporarily
        // unavailable; list() is the existing best-effort fallback.
        try { this.projectMemory = await this.wait(() => this.dependencies.projectMemory!.list()); }
        catch { this.projectMemory = []; }
      }
    }

    for (;;) {
      this.signal.throwIfAborted();

      const request = JSON.stringify({
        phase,
        payload,
        memory: {
          observations: recent,
          diagnoses: this.diagnoses,
          decisions: this.decisions,
          projectContext: this.projectContext ? compactProjectContext(this.projectContext) : undefined,
          projectMemory: this.projectMemory.slice(0, 12).map((entry) => ({ kind: entry.kind, content: entry.content, confidence: entry.confidence, source: entry.source })),
        },
      });

      const attachUserImages = this.userImages.length > 0 &&
        (phase === "understand" || phase === "plan" || phase === "replan" || phase === "respond");
      const images = [
        ...(attachUserImages ? this.userImages : []),
        ...(options.images ?? []),
      ];
      const prepared = await this.wait(() =>
        this.dependencies.reasoner.prepare(request, {
          signal: this.signal,
          maxContextTokens: this.limits.maxContextTokens,
          ...(images.length > 0 ? { images } : {}),
        }),
      );

      if (!Number.isSafeInteger(prepared.inputTokens) || prepared.inputTokens < 1) {
        throw new Stop("Invalid inference token estimate");
      }

      const estimatedContext = prepared.inputTokens + (this.limits.maxOutputTokens > 0 ? this.limits.maxOutputTokens : 0);

      if (estimatedContext > this.limits.maxContextTokens) {
        if (recent.length === 0) {
          throw new Stop("Required context exceeds capacity");
        }
        recent.shift();
        continue;
      }

      // TokenBudget inside the reasoner/gateway is authoritative for
      // reservation, pricing, concurrency, and provider overruns.
      // Brain keeps only telemetry here to avoid double-reserving tokens.
      this.usage.modelCalls += 1;

      const result = await this.wait(() =>
        prepared.invoke({
          signal: this.signal,
          maxOutputTokens: options.maxOutputTokens ?? this.limits.maxOutputTokens,
        }),
      );

      const actual = result.usage.inputTokens + result.usage.outputTokens;

      if (
        !Number.isSafeInteger(result.usage.inputTokens) ||
        !Number.isSafeInteger(result.usage.outputTokens) ||
        result.usage.inputTokens < 0 ||
        result.usage.outputTokens < 0
      ) {
        throw new Stop("Invalid inference usage");
      }

      this.usage.reservedOrUsedTokens += actual;

      if (this.usage.reservedOrUsedTokens > this.limits.maxTokens) {
        throw new Stop("Token budget exhausted");
      }

      return result.value;
    }
  }

  private withoutNonCodingVerification(
    plan: ExecutionPlan,
    task: string,
    understanding?: TaskUnderstanding,
  ): ExecutionPlan {
    if (isCodingTask(task, understanding, plan)) return plan;
    const steps = plan.steps.filter((step) => !isProjectVerificationTool(step.call.tool));
    if (steps.length === 0 || steps.length === plan.steps.length) return plan;
    const kept = new Set(steps.map((step) => step.id));
    return {
      ...plan,
      steps: steps.map((step) => ({
        ...step,
        dependencies: step.dependencies.filter((id) => kept.has(id)),
      })),
    };
  }

  private validatePlan(plan: ExecutionPlan): ExecutionPlan {
    plan = this.withoutNonCodingVerification(plan, this.activeTask, this.activeUnderstanding);
    topologicalOrder(plan);

    if (plan.steps.length > this.limits.maxSteps) {
      throw new Stop("Plan step budget exceeded");
    }

    for (const step of plan.steps) {
      const descriptor = this.dependencies.tools.describe(step.call.tool);

      if (!descriptor) {
        throw new RecoverableFailure(
          "tool_error",
          `Unknown or unavailable tool: ${step.call.tool}`,
        );
      }

      if (
        descriptor.effects.includes("shell") &&
        this.dependencies.allowShell === false
      ) {
        throw new RecoverableFailure(
          "permission_error",
          `Shell execution is disabled: ${step.call.tool}`,
        );
      }

      if (
        descriptor.effects.includes("network") &&
        this.dependencies.allowNetwork === false &&
        !step.call.tool.startsWith("browser.")
      ) {
        throw new RecoverableFailure(
          "network_error",
          `Network access is disabled: ${step.call.tool}`,
        );
      }
    }

    return plan;
  }

  private async respond(input: BrainRunInput, understanding: TaskUnderstanding): Promise<string> {
    const value = await this.infer("respond", {
      task: input.task,
      referenceContext: priorReferenceContext(input.context),
      understanding,
      ...(this.userImages.length ? { attachedImages: this.userImages.length } : {}),
    });
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Stop("Conversational response must be a JSON object");
    }
    const response = (value as Record<string, unknown>).response;
    if (typeof response !== "string" || !response.trim()) {
      throw new Stop("Conversational response was empty or malformed");
    }
    return response.trim().slice(0, 12_000);
  }

  private async understand(input: BrainRunInput): Promise<TaskUnderstanding> {
    if (input.understanding !== undefined) {
      return parseUnderstanding(input.understanding);
    }

    const payload = {
      task: input.task,
      referenceContext: priorReferenceContext(input.context),
      availableTools: this.dependencies.tools.listTools?.() ?? [],
      repository: this.repositoryMap ? compactRepositoryMap(this.repositoryMap) : undefined,
      ...(this.userImages.length ? {
        attachedImages: this.userImages.length,
        instruction: "The user attached image(s). Look at them. Read visible text in Thai or English, describe screenshots, and use the image as context for follow-up work such as finding a matching product. If the request is only about the image, answer in conversation mode.",
      } : {}),
    };
    let value = await this.infer("understand", payload);
    try {
      return parseUnderstanding(value);
    } catch (firstError) {
      // Match the bounded plan-repair behavior: request exactly one corrected
      // understanding, then validate it again. Never infer or fill missing
      // safety fields locally; malformed risk values and non-list structures
      // still fail closed if the model cannot repair them.
      value = await this.infer("understand", {
        ...payload,
        outputContractRepair: {
          error: errorMessage(firstError),
          invalidResponse: preview(value, 4_000).text,
          instruction: "Return a complete corrected understanding JSON object. Every list field must be a JSON array of strings (use [] when empty); risk must be exactly low, medium, or high. Do not omit required fields or add prose.",
        },
      });
      return parseUnderstanding(value);
    }
  }

  private async delegateSubagent(
    task: string,
    context: Record<string, unknown>,
    failureCategory?: string,
  ): Promise<SubagentResult | undefined> {
    const runtime = this.dependencies.subagents;
    if (!runtime) return undefined;

    if (this.usage.modelCalls >= this.limits.maxModelCalls) {
      throw new Stop("Model-call budget exhausted");
    }

    const firstRole = roleForTask(task, failureCategory);
    const availableTools = subagentToolCatalog(this.dependencies.tools);
    // The delegated prompt is a separate context channel from the structured
    // evidence object. Bound it too: otherwise a huge task string can overflow
    // the provider context even after the coordinator has compacted context.
    const maxDelegatedTaskBytes = 24 * 1024;
    const taskBytes = Buffer.from(task, "utf8");
    const boundedTask = taskBytes.byteLength <= maxDelegatedTaskBytes
      ? task
      : [
          taskBytes.subarray(0, Math.floor(maxDelegatedTaskBytes * 0.75)).toString("utf8"),
          "\n\n[SOFIA: middle of delegated task omitted to fit the specialist context budget]\n\n",
          taskBytes.subarray(-Math.floor(maxDelegatedTaskBytes * 0.25)).toString("utf8"),
        ].join("");
    const runRole = async (role: ReturnType<typeof roleForTask>, delegatedTask: string) => {
      if (this.usage.modelCalls >= this.limits.maxModelCalls) {
        throw new Stop("Model-call budget exhausted during subagent recovery");
      }
      this.usage.modelCalls += 1;
      return await this.wait(() => runtime.run({
        role,
        task: delegatedTask,
        context,
        availableTools,
        signal: this.signal,
      }));
    };

    let result: SubagentResult;
    this.emit({ type: "brain.recovery.started", recoveryStrategy: "run_specialist", recoveryOutcome: "started" });
    try {
      result = await runRole(firstRole, boundedTask);
      this.emit({ type: "brain.recovery.completed", recoveryStrategy: "run_specialist", recoveryOutcome: "completed" });
    } catch (firstError) {
      // One bounded fallback to a different specialist role; never replay the same prompt.
      const fallbackRole = firstRole === "debugger" ? "explorer" : "debugger";
      const failure = errorMessage(firstError).slice(0, 1_000);
      const failureFingerprint = createHash("sha256").update(firstRole + ":" + failure).digest("hex").slice(0, 16);
      this.emit({ type: "brain.recovery.replanned", category: "tool_error", recoveryStrategy: "switch_subagent_role:" + firstRole + "->" + fallbackRole, recoveryOutcome: "replanned", recoveryFingerprint: failureFingerprint });
      try {
        result = await runRole(fallbackRole, boundedTask + "\n\nRECOVERY CONTEXT: The " + firstRole +
          " subagent failed: " + failure + ". Reassess the supplied evidence independently. Do not assume the previous attempt succeeded.");
        this.emit({ type: "brain.recovery.completed", category: "tool_error", recoveryStrategy: "switch_subagent_role:" + firstRole + "->" + fallbackRole, recoveryOutcome: "completed", recoveryFingerprint: failureFingerprint });
      } catch (fallbackError) {
        this.emit({ type: "brain.recovery.stopped", category: "tool_error", recoveryStrategy: "switch_subagent_role:" + firstRole + "->" + fallbackRole, recoveryOutcome: "stopped", recoveryFingerprint: failureFingerprint });
        throw new RecoverableFailure("tool_error", "Subagent " + firstRole + " failed and fallback " + fallbackRole +
          " also failed: " + errorMessage(fallbackError).slice(0, 1_000), false, "failed");
      }
    }
    this.emit({ type: "brain.subagent.completed" });
    return result;
  }

  private async applySubagentProposal(proposal: { tool: string; input: Record<string, unknown>; reason: string }, principalId?: string): Promise<boolean> {
    // The same canonical catalog policy is used when exposing tools to the
    // specialist and when validating its proposal. ToolGateway remains the
    // final authority and executeStep still enforces effects/approvals.
    if (!isSubagentToolAllowed(proposal.tool, this.dependencies.tools)) return false;
    this.move("replanning");
    this.move("executing");
    await this.executeStep({
      id: "delegated-" + this.usage.steps,
      objective: proposal.reason,
      dependencies: [],
      call: { tool: proposal.tool, input: proposal.input },
    }, principalId);
    this.move("observing");
    return true;
  }

  private async inferValidatedPlan(
    phase: "plan" | "replan",
    payload: Record<string, unknown>,
  ): Promise<ExecutionPlan> {
    let value = await this.infer(phase, payload);
    try {
      return this.validatePlan(parsePlan(value, this.limits.maxSteps));
    } catch (firstError) {
      // Never guess a tool call: request one bounded schema repair, then fail closed.
      value = await this.infer(phase, {
        ...payload,
        outputContractRepair: {
          error: errorMessage(firstError),
          invalidResponse: preview(value, 8_000).text,
          instruction: "Return a complete corrected JSON plan. Every steps[] item MUST include call: { tool: registered tool name, input: object }. Do not omit call, invent tools, or claim execution.",
        },
      });
      return this.validatePlan(parsePlan(value, this.limits.maxSteps));
    }
  }

  private async plan(
    input: BrainRunInput,
    understanding: TaskUnderstanding,
  ): Promise<ExecutionPlan> {
    if (input.plan !== undefined) {
      return this.validatePlan(
        parsePlan(input.plan, this.limits.maxSteps),
      );
    }

    return this.inferValidatedPlan("plan", {
      task: input.task,
      referenceContext: priorReferenceContext(input.context),
      understanding,
      availableTools: this.dependencies.tools.listTools?.() ?? [],
      repository: this.repositoryMap ? compactRepositoryMap(this.repositoryMap) : undefined,
      stepOutputReferences: STEP_OUTPUT_REFERENCE_SYNTAX,
      ...(isCodingTask(input.task, understanding) ? {} : {
        verificationPolicy: "This is not a coding task. Do not plan project.verify, typecheck, test, or build steps.",
      }),
    });
  }

  private async executeStep(step: ExecutionPlan["steps"][number], principalId?: string): Promise<Observation> {
    this.signal.throwIfAborted();

    if (this.usage.steps >= this.limits.maxSteps) {
      throw new Stop("Step budget exhausted");
    }

    this.usage.steps += 1;

    this.emit({
      type: "brain.step.started",
      stepId: step.id,
      count: this.usage.steps,
    });

    const descriptor = this.dependencies.tools.describe(step.call.tool);
    if (!descriptor) {
      throw new RecoverableFailure(
        "tool_error",
        `Unknown tool: ${step.call.tool}`,
      );
    }

    const resolvedInput = this.resolveStepInput(step.call.tool, step.call.input);
    const call = { tool: step.call.tool, input: resolvedInput };

    this.emit({
      type: "brain.tool.started",
      stepId: step.id,
    });

    const retrySafeCall = isIdempotentRetryableCall(call.tool, call.input, descriptor.effects);
    const maxAttempts = retrySafeCall ? 3 : 1;
    let result: ToolResult | undefined;
    let lastFailure: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      lastFailure = undefined;
      try {
        result = await this.io(() =>
          this.dependencies.tools.execute(call, {
            runId: this.runId,
            ...(principalId ? { principalId } : {}),
            signal: this.signal,
            requireApproval:
              descriptor.effects.includes("destructive") ||
              descriptor.effects.includes("write") ||
              descriptor.effects.includes("shell"),
            notifyApproval: (waiting) => {
              if (waiting) {
                this.pauseRunTimeout?.();
                if (this.state === "executing") {
                  this.move("waiting_approval");
                }
              } else {
                if (this.state === "waiting_approval") {
                  this.move("executing");
                }
                this.resumeRunTimeout?.();
              }
            },
          }),
        );
      } catch (error) {
        if (this.signal.aborted) throw error;
        lastFailure = error;
        result = {
          ok: false,
          outcome: retrySafeCall ? "safe_to_retry" : "uncertain",
          data: null,
          evidenceId: "threw-" + step.id,
          error: { category: failureCategory(error), message: errorMessage(error) },
        };
      }

      // A browser navigation can finish at the remote page even when the
      // navigation call loses its acknowledgement. Confirm with a read-only
      // observation, including same-site redirects such as apex ↔ www.
      if (result && !result.ok && isBrowserNavigationCall(call.tool)) {
        const confirmed = await this.confirmBrowserNavigation({ ...step, call }, principalId);
        if (confirmed) result = confirmed;
      }
      if (result && !result.ok && (
        call.tool === "browser.click" ||
        call.tool === "browser.action" ||
        call.tool === "browser.search" ||
        isSearchSubmitBrowserCall(call.tool, call.input)
      )) {
        const confirmed = await this.confirmBrowserActionAfterTimeout(
          { ...step, call },
          principalId,
          result.error?.message ?? "",
          result.outcome,
        );
        if (confirmed) result = confirmed;
      }

      if (result?.ok) break;
      // Policy and schema denials never started, so retrying the same call cannot help.
      if (result?.outcome === "not_started") break;
      const failureText = result?.error?.message ?? "";
      // Repeating a definitive browser failure (missing selector, strict mode, unknown
      // page) cannot succeed; observe and adapt instead of issuing the same call again.
      if (isDefinitiveBrowserToolFailure(step.call.tool, failureText)) break;
      if (!retrySafeCall || attempt === maxAttempts) break;
      // Retry only calls classified as idempotent/read-only, with bounded backoff.
      // Never replay a write or an action whose remote outcome is uncertain.
      await this.wait(() => new Promise<void>((resolve) => {
        setTimeout(resolve, 150 * attempt);
      }));
    }

    if (!result) {
      throw new RecoverableFailure("tool_error", "Tool execution produced no result");
    }
    if (!result.ok && lastFailure && this.signal.aborted) throw lastFailure;

    const p = preview(result.data);
    const fenced = fenceUntrustedOutput(step.call.tool, p.text);
    const observation: Observation = {
      stepId: step.id, tool: step.call.tool, ok: result.ok, evidenceId: result.evidenceId,
      preview: fenced.text, truncated: p.truncated,
      ...(fenced.suspicious ? { suspicious: true } : {}),
    };

    this.observations.push(observation);
    this.evidenceIndex.push(result.evidenceId);
    if (result.ok) this.stepOutputs.set(step.id, result.data);
    if (result.ok && result.data && typeof result.data === "object" && "url" in (result.data as Record<string, unknown>)) {
      const url = (result.data as { url?: unknown }).url;
      if (typeof url === "string") this.lastBrowserUrl = url;
    }

    this.emit({
      type: result.ok ? "brain.tool.completed" : "brain.tool.failed",
      stepId: step.id,
    });
    if (result.ok && this.pendingToolRecovery) {
      this.emit({
        type: "brain.recovery.completed",
        stepId: step.id,
        recoveryStrategy: this.pendingToolRecovery.strategy,
        recoveryOutcome: "completed",
        recoveryFingerprint: this.pendingToolRecovery.fingerprint,
      });
      this.pendingToolRecovery = undefined;
    }

    this.emit({
      type: "brain.observation.created",
      stepId: step.id,
    });

    if (!result.ok) {
      const message = result.error?.message ?? "Tool execution failed";
      const category = result.error?.category ?? "tool_error";
      const outcome = result.outcome ?? (retrySafeCall ? "safe_to_retry" : "uncertain");
      const recoveryFingerprint = createHash("sha256")
        .update(JSON.stringify({ category, tool: call.tool, outcome, message: message.toLowerCase().replace(/\\s+/g, " ").slice(0, 240) }))
        .digest("hex")
        .slice(0, 16);
      logSofia("brain.tool.failed", {
        runId: this.runId,
        stepId: step.id,
        tool: step.call.tool,
        outcome,
        error: message.slice(0, 500),
      });
      this.emit({
        type: "brain.recovery.started",
        stepId: step.id,
        category,
        recoveryStrategy: "classify_tool_failure",
        recoveryOutcome: "started",
        recoveryFingerprint,
      });
      const definitive = outcome === "not_started" ||
        outcome === "safe_to_retry" ||
        outcome === "failed" ||
        retrySafeCall;
      // Permission and policy denials are hard boundaries: do not issue any
      // follow-up browser calls or attempt an alternate recovery route.
      if (category === "permission_error" || isPolicyBlockedFailure(message)) {
        this.emit({
          type: "brain.recovery.stopped",
          stepId: step.id,
          category: "permission_error",
          recoveryStrategy: "stop_permission_boundary",
          recoveryOutcome: "stopped",
          recoveryFingerprint,
        });
        throw new Stop(userFacingBrainFailure(message));
      }
      if (call.tool.startsWith("browser.") && call.tool !== "browser.observe") {
        await this.observeBrowserAfterFailure({ ...step, call }, principalId, message);
      }
      // An uncertain side effect is never replayed. Reconcile observable state
      // first, then let the planner choose a genuinely different next step.
      const recoveryStrategy = outcome === "uncertain"
        ? "inspect_evidence_before_any_further_action"
        : retrySafeCall || outcome === "safe_to_retry"
          ? "switch_tool_after_bounded_read_retry"
          : "choose_alternative_tool_or_replan";
      this.emit({
        type: "brain.recovery.replanned",
        stepId: step.id,
        category,
        recoveryStrategy,
        recoveryOutcome: "replanned",
        recoveryFingerprint,
      });
      this.pendingToolRecovery = { fingerprint: recoveryFingerprint, strategy: recoveryStrategy };
      throw new RecoverableFailure(
        category,
        message,
        definitive,
        outcome,
      );
    }

    return observation;
  }

  private resolveStepInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
    const interpolated = interpolateStepInputs(input, this.stepOutputs);
    const next = interpolated && typeof interpolated === "object" && !Array.isArray(interpolated)
      ? { ...(interpolated as Record<string, unknown>) }
      : { ...input };
    if (tool.startsWith("browser.")) {
      for (const key of ["pageId", "page_id"] as const) {
        const value = next[key];
        if (typeof value === "string" && (looksLikeUnresolvedStepReference(value) || value.startsWith("$steps.") || value.includes("{{steps."))) {
          delete next[key];
        }
      }
    }
    return next;
  }

  private async confirmBrowserActionAfterTimeout(
    step: ExecutionPlan["steps"][number],
    principalId: string | undefined,
    failureMessage: string,
    outcome?: ToolResult["outcome"],
  ): Promise<ToolResult | undefined> {
    // Gateways can report an uncertain side effect without calling it a timeout.
    if (outcome !== "uncertain" && !/timed?\s*out|timeout/i.test(failureMessage)) return undefined;
    if (isHighRiskBrowserCall(step.call.tool, step.call.input)) return undefined;
    try {
      const pageId = step.call.input.pageId ?? step.call.input.page_id;
      const observed = await this.dependencies.tools.execute(
        { tool: "browser.observe", input: typeof pageId === "string" && !looksLikeUnresolvedStepReference(pageId) ? { pageId } : {} },
        {
          runId: this.runId,
          ...(principalId ? { principalId } : {}),
          signal: this.signal,
          requireApproval: false,
          notifyApproval: () => {},
        },
      );
      const data = observed.data && typeof observed.data === "object" ? observed.data as Record<string, unknown> : undefined;
      const url = typeof data?.url === "string" ? data.url : undefined;
      const navigated = Boolean(url && this.lastBrowserUrl && url !== this.lastBrowserUrl);

      // SPA actions often update the page without changing its URL. Reconcile
      // those only when a previously observed page had meaningful content and
      // the fresh read shows a content/title transition. A missing selector by
      // itself is deliberately not accepted as proof.
      const previous = [...this.observations].reverse().find(
        (item) => item.ok && item.tool.startsWith("browser.") && item.preview.trim(),
      );
      let pageStateChanged = false;
      if (previous && data) {
        try {
          const before = JSON.parse(previous.preview) as Record<string, unknown>;
          const beforeContent = typeof before.content === "string" ? before.content.trim() : "";
          const afterContent = typeof data.content === "string" ? data.content.trim() : "";
          const beforeTitle = typeof before.title === "string" ? before.title.trim() : "";
          const afterTitle = typeof data.title === "string" ? data.title.trim() : "";
          pageStateChanged = Boolean(
            (beforeContent && afterContent && beforeContent !== afterContent) ||
            (beforeTitle && afterTitle && beforeTitle !== afterTitle),
          );
        } catch {
          // Unparseable or compacted evidence cannot establish a page transition.
        }
      }

      // A form submit may complete without navigation or a title change. Accept it
      // only when the fresh page contains an explicit submission receipt; never
      // infer success from a missing button or a transport timeout alone.
      const confirmedFormSubmission = isFormSubmissionBrowserCall(step.call.tool, step.call.input) &&
        hasFormSubmissionConfirmation(data);
      if (observed.ok && observed.evidenceId && (navigated || pageStateChanged || confirmedFormSubmission)) {
        if (url) this.lastBrowserUrl = url;
        return {
          ok: true,
          outcome: "completed",
          data: { ...(data ?? {}), reconciledAfterTimeout: true },
          evidenceId: observed.evidenceId,
        };
      }
    } catch {
      // Observation is best-effort; the caller may retry a non-high-risk action.
    }
    return undefined;
  }

  private async observeBrowserAfterFailure(
    step: ExecutionPlan["steps"][number],
    principalId: string | undefined,
    failureMessage: string,
  ): Promise<void> {
    const pageId = step.call.input.pageId ?? step.call.input.page_id;
    try {
      const observed = await this.dependencies.tools.execute(
        { tool: "browser.observe", input: typeof pageId === "string" ? { pageId } : {} },
        {
          runId: this.runId,
          ...(principalId ? { principalId } : {}),
          signal: this.signal,
          requireApproval: false,
          notifyApproval: () => {},
        },
      );
      const previewText = preview(observed.data).text;
      this.observations.push({
        stepId: step.id + ":recover-observe",
        tool: "browser.observe",
        ok: observed.ok,
        evidenceId: observed.evidenceId,
        preview: fenceUntrustedOutput("browser.observe", previewText).text,
        truncated: preview(observed.data).truncated,
      });
      logSofia("brain.browser.observe_after_failure", {
        runId: this.runId,
        stepId: step.id,
        tool: step.call.tool,
        observed: observed.ok,
        error: failureMessage.slice(0, 200),
      });
    } catch {
      // Observation is advisory; replanning still proceeds from the tool error.
    }
  }

  private async confirmBrowserNavigation(
    step: ExecutionPlan["steps"][number],
    principalId?: string,
  ): Promise<ToolResult | undefined> {
    const navigationPageId = step.call.input.pageId ?? step.call.input.page_id;
    if (typeof step.call.input.url !== "string") {
      return undefined;
    }
    try {
      const observed = await this.dependencies.tools.execute(
        { tool: "browser.observe", input: typeof navigationPageId === "string" ? { pageId: navigationPageId } : {} },
        {
          runId: this.runId,
          ...(principalId ? { principalId } : {}),
          signal: this.signal,
          requireApproval: false,
          notifyApproval: () => {},
        },
      );
      const observedData = observed.data && typeof observed.data === "object"
        ? observed.data as Record<string, unknown>
        : undefined;
      if (observed.ok && observed.evidenceId && navigationObserveAccepts(step.call.input.url, observedData?.url)) {
        const rendered = preview(observed.data);
        this.observations.push({
          stepId: step.id + ":nav-observe",
          tool: "browser.observe",
          ok: true,
          evidenceId: observed.evidenceId,
          preview: fenceUntrustedOutput("browser.observe", rendered.text).text,
          truncated: rendered.truncated,
        });
        return {
          ok: true,
          outcome: "completed",
          data: {
            url: observedData?.url,
            title: observedData?.title,
            reconciledAfterUncertainNavigation: true,
          },
          evidenceId: observed.evidenceId,
        };
      }
    } catch {
      // Observation is best-effort; the caller retries idempotent navigation.
    }
    return undefined;
  }

  private async verify(
    criteria: readonly AcceptanceCriterion[],
    principalId?: string,
  ): Promise<VerificationResult[]> {
    this.move("verifying");
    this.emit({ type: "brain.verification.started" });

    const snapshot = await this.io(() =>
      this.dependencies.tools.snapshot(this.signal),
    );

    const results: VerificationResult[] = [];

    for (const criterion of criteria) {
      this.signal.throwIfAborted();
      this.emit({ type: "brain.tool.started", stepId: criterion.id });
      const probe = {
        tool: criterion.probe.tool,
        input: this.resolveStepInput(criterion.probe.tool, criterion.probe.input),
      };
      const probeDescriptor = this.dependencies.tools.describe(probe.tool);
      const probeEffects = probeDescriptor?.effects ?? [];
      // Fail closed: an unknown or unclassified tool is not evidence that it is
      // read-only. Acceptance probes must be explicitly registered as read-only.
      if (!probeDescriptor || probeEffects.length === 0 || probeEffects.some((effect) => effect !== "read")) {
        throw new Stop(`Verification probe must be explicitly read-only: ${probe.tool}`);
      }
      const result = await this.io(() =>
        this.dependencies.tools.execute(probe, {
          runId: this.runId,
          ...(principalId ? { principalId } : {}),
          signal: this.signal,
          requireApproval: false,
          notifyApproval: () => {
            throw new Stop("Verification probes cannot request approval");
          },
        }),
      );

      if (!result.evidenceId) {
        throw new Stop(`Verification probe returned no evidence: ${criterion.id}`);
      }

      const disabledUnrequired = !result.ok
        && isProjectVerificationTool(probe.tool)
        && /disabled by policy/i.test(result.error?.message ?? "")
        && !isCodingTask(this.activeTask, this.activeUnderstanding);

      // A failed read must never be fed to a success evaluator: adapters may
      // return partial/stale data on failure, and evaluators are not required
      // to treat that data as trustworthy.
      const confirmedOutcome = result.outcome === undefined || result.outcome === "completed";
      if ((!result.ok || !confirmedOutcome) && !disabledUnrequired) {
        results.push({
          criterionId: criterion.id,
          passed: false,
          detail: result.error?.message
            ?? (result.outcome
              ? `Verification probe outcome was not confirmed: ${result.outcome}`
              : "Verification probe failed"),
          evidenceIds: [result.evidenceId],
          workspaceRevision: snapshot.revision,
        });
        this.emit({ type: "brain.verification.completed", passed: false });
        return results;
      }

      if (disabledUnrequired) {
        results.push({
          criterionId: criterion.id,
          passed: true,
          detail: "Project verification is disabled by policy and is not required for this task.",
          evidenceIds: [result.evidenceId],
          workspaceRevision: snapshot.revision,
        });
        continue;
      }

      const evaluated = criterion.evaluate(result.data);
      if (
        !evaluated ||
        typeof evaluated.passed !== "boolean" ||
        typeof evaluated.detail !== "string" ||
        !evaluated.detail.trim()
      ) {
        throw new Stop(`Verification evaluator returned an invalid result: ${criterion.id}`);
      }

      results.push({
        criterionId: criterion.id,
        passed: evaluated.passed,
        detail: evaluated.detail.slice(0, 2_000),
        evidenceIds: [result.evidenceId],
        workspaceRevision: snapshot.revision,
      });

      if (!(results.at(-1)?.passed)) {
        this.emit({
          type: "brain.verification.completed",
          passed: false,
        });
        return results;
      }
    }

    this.emit({ type: "brain.verification.completed", passed: true });
    return results;
  }

  private diagnose(error: unknown): Diagnosis {
    const category = failureCategory(error);
    const message = errorMessage(error);
    const diagnosis = diagnosisFromFailure(
      { category, message, source: "tool", files: this.observations.slice(-6).map((item) => item.tool) },
      this.diagnoses,
    );
    diagnosis.attemptedStrategies = [
      ...new Set(this.decisions.map((decision) => decision.strategy)),
    ];
    this.diagnoses.push(diagnosis);
    this.emit({ type: "brain.diagnosis.created", category: diagnosis.category, count: diagnosis.repeated });
    return diagnosis;
  }

  private async replan(
    task: string,
    understanding: TaskUnderstanding,
    previousPlan: ExecutionPlan,
    diagnosis: Diagnosis,
  ): Promise<ExecutionPlan> {
    if (this.usage.replans >= this.limits.maxReplans) {
      throw new Stop("Replan budget exhausted");
    }

    this.usage.replans += 1;
    this.move("replanning");

    const strategy: Strategy = preferredStrategy(diagnosis.category, diagnosis.attemptedStrategies);

    const reason = `Replanning after ${diagnosis.category}: ${diagnosis.message}`;

    this.decisions.push({ strategy, reason });

    this.emit({
      type: "brain.replan.started",
      count: this.usage.replans,
    });

    const taskType = understanding.requiredCapabilities[0] ?? "general";
    let skills = matchSkills(diagnosis.category, diagnosis.message, 5, this.dependencies.skillLedger);
    if (this.dependencies.evolution) {
      const ranking = new Map(this.dependencies.evolution.rank(skills.map(skill => skill.id), taskType).map(item => [item.id, item.score]));
      skills = [...skills].sort((a, b) => (ranking.get(b.id) ?? 0) - (ranking.get(a.id) ?? 0));
    }
    if (skills[0]) {
      this.selectedSkillIds.add(skills[0].id);
      this.activeSkillId = skills[0].id;
    }
    const lastBrowserObservation = [...this.observations].reverse().find((item) => item.tool === "browser.observe");
    const plan = await this.inferValidatedPlan("replan", {
      task,
      referenceContext: priorReferenceContext(this.activeContext),
      understanding,
      previousPlan,
      diagnosis,
      strategy,
      matchedSkills: compactSkillContext(skills),
      repository: this.repositoryMap ? compactRepositoryMap(this.repositoryMap) : undefined,
      stepOutputReferences: STEP_OUTPUT_REFERENCE_SYNTAX,
      ...(isCodingTask(task, understanding, previousPlan) ? {} : {
        verificationPolicy: "This is not a coding task. Do not plan project.verify, typecheck, test, or build steps.",
      }),
      ...(diagnosis.message && /browser\./i.test(diagnosis.message + JSON.stringify(previousPlan))
        ? {
            browserRecovery: {
              instruction: "A browser tool failed. Read the latest page observation and choose a different action. Do not repeat the same broken call or selector. pageId is optional. Prefer browser.search or browser.type with pressEnter for search boxes, and click a visible role/name if a selector matches multiple nodes.",
              lastObservation: lastBrowserObservation,
            },
          }
        : {}),
    });

    const previousFingerprint = planFingerprint(previousPlan);
    const nextFingerprint = planFingerprint(plan);

    if (previousFingerprint === nextFingerprint) {
      throw new Stop("Replanner returned the same effective plan");
    }

    return plan;
  }

  private browserWasUsed(plan?: ExecutionPlan): boolean {
    return this.observations.some((item) => item.tool.startsWith("browser.")) ||
      Boolean(plan?.steps.some((step) => step.call.tool.startsWith("browser.")));
  }

  private async captureFinalBrowserEvidence(plan: ExecutionPlan | undefined, principalId?: string): Promise<void> {
    if (!this.browserWasUsed(plan)) return;
    const isExplicitlyReadOnly = (tool: string): boolean => {
      const descriptor = this.dependencies.tools.describe(tool);
      return Boolean(
        descriptor &&
        descriptor.effects.length > 0 &&
        descriptor.effects.every((effect) => effect === "read" || (tool.startsWith("browser.") && effect === "browser")),
      );
    };
    // Final evidence capture must never invoke an unclassified or mutating tool,
    // even if it is registered under a familiar browser.observe/screenshot name.
    const canObserve = isExplicitlyReadOnly("browser.observe");
    const canScreenshot = isExplicitlyReadOnly("browser.screenshot");
    if (!canObserve && !canScreenshot) return;
    const lastObserve = [...this.observations].reverse().find((item) => item.tool === "browser.observe" && item.ok);
    const observeHasContent = Boolean(lastObserve);
    const context = {
      runId: this.runId,
      ...(principalId ? { principalId } : {}),
      signal: this.signal,
      requireApproval: false,
      notifyApproval: () => {},
    };
    if (!observeHasContent && canObserve) {
      try {
        const observed = await this.dependencies.tools.execute({ tool: "browser.observe", input: {} }, context);
        const rendered = preview(observed.data);
        this.observations.push({
          stepId: "final-observe",
          tool: "browser.observe",
          ok: observed.ok,
          evidenceId: observed.evidenceId,
          preview: fenceUntrustedOutput("browser.observe", rendered.text).text,
          truncated: rendered.truncated,
        });
      } catch {
        // Final observation is best-effort; the answer can still use earlier evidence.
      }
    }
    await this.recoverBlockedSearch(plan, principalId);
    if (canScreenshot) {
      try {
        const shot = await this.dependencies.tools.execute({ tool: "browser.screenshot", input: {} }, context);
        const rendered = preview(shot.data);
        this.observations.push({
          stepId: "final-screenshot",
          tool: "browser.screenshot",
          ok: shot.ok,
          evidenceId: shot.evidenceId,
          preview: fenceUntrustedOutput("browser.screenshot", rendered.text).text,
          truncated: rendered.truncated,
        });
      } catch {
        // Screenshot capture is best-effort and must not fail a completed job.
      }
    }
  }

  private lastBrowserObservationBlocked(): boolean {
    const last = [...this.observations].reverse().find((item) => item.tool.startsWith("browser.") && item.tool !== "browser.screenshot");
    return Boolean(last && isBlockedObservationPreview(last.preview));
  }

  private async recoverBlockedSearch(plan: ExecutionPlan | undefined, principalId?: string): Promise<void> {
    if (!this.browserWasUsed(plan) || !isSearchTask(this.activeTask)) return;
    if (!this.dependencies.tools.describe("browser.goto") || !this.dependencies.tools.describe("browser.observe")) return;
    const last = [...this.observations].reverse().find((item) => item.tool === "browser.observe" || item.tool === "browser.search" || item.tool === "browser.goto" || item.tool === "browser.open");
    if (last && !isBlockedObservationPreview(last.preview) && !this.lastBrowserObservationBlocked()) return;
    const context = {
      runId: this.runId,
      ...(principalId ? { principalId } : {}),
      signal: this.signal,
      requireApproval: false,
      notifyApproval: () => {},
    };
    for (const url of fallbackSearchUrls(this.activeTask)) {
      try {
        await this.dependencies.tools.execute({ tool: "browser.goto", input: { url } }, context);
        const observed = await this.dependencies.tools.execute({ tool: "browser.observe", input: {} }, context);
        const rendered = preview(observed.data);
        this.observations.push({
          stepId: "fallback-observe",
          tool: "browser.observe",
          ok: observed.ok,
          evidenceId: observed.evidenceId,
          preview: fenceUntrustedOutput("browser.observe", rendered.text).text,
          truncated: rendered.truncated,
        });
        if (observed.ok && !isBlockedObservationPreview(rendered.text) && rendered.text.trim()) return;
      } catch {
        // Try the next public source. Never solve or bypass a CAPTCHA.
      }
    }
  }

  /**
   * Visual observation: when the task is visual (maps, traffic, charts) or the page
   * text is sparse, send the captured screenshot to a vision-capable route and keep
   * its description as evidence for the final answer.
   */
  private async describeScreenshotVisually(input: BrainRunInput): Promise<string | undefined> {
    if (!this.browserWasUsed()) return undefined;
    const shots = browserScreenshotStore.peekAll(this.runId, input.principalId)
      .filter((shot) => !isBlankPng(shot.bytes));
    const shot = shots.at(-1);
    if (!shot) return undefined;
    const pageObservations = this.observations.filter((item) => item.tool.startsWith("browser.") && item.tool !== "browser.screenshot" && item.ok);
    const text = pageObservations.map((item) => item.preview).join("\n");
    const urls = [...new Set(pageObservations.map((item) => item.preview.match(/https?:\/\/[^\s"'<>]+/)?.[0]).filter((url): url is string => Boolean(url)))];
    if (!isVisualTask(input.task) && !isSparsePageText(text)) return undefined;
    try {
      const value = await this.infer("respond", {
        task: input.task,
        referenceContext: priorReferenceContext(input.context),
        sourceUrls: urls.slice(-4),
        observations: pageObservations.slice(-4),
        instruction: "Look at the attached browser screenshot. Describe the visible facts that answer the user's task: for maps or traffic, read road colours (green = clear, orange/yellow = slow, red/dark red = congested), place and road labels, and incidents. Transcribe visible labels exactly. If the screenshot does not show the requested information, say so. Do not guess. Reply with JSON {response: facts in the user's language}.",
      }, {
        images: [{ mediaType: "image/png", base64: shot.bytes.toString("base64") }],
        maxOutputTokens: 0,
      });
      const response = value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>).response
        : value;
      if (typeof response !== "string" || !response.trim()) return undefined;
      const description = response.trim();
      this.observations.push({
        stepId: "visual-observation",
        tool: "browser.screenshot.vision",
        ok: true,
        evidenceId: "visual-" + shot.capturedAt,
        preview: fenceUntrustedOutput("browser.screenshot.vision", JSON.stringify({ sourceUrls: urls.slice(-4), screenshot: "attached", visualDescription: description })).text,
        truncated: false,
      });
      logSofia("brain.vision.observed", { runId: this.runId, sources: urls.length });
      return description;
    } catch (error) {
      logSofia("brain.vision.unavailable", { runId: this.runId, reason: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
      return undefined;
    }
  }

  private async synthesizeActionAnswer(
    input: BrainRunInput,
    understanding: TaskUnderstanding,
    changedFiles: string[],
  ): Promise<string> {
    const fallback = fallbackAnswerFromObservations({
      task: input.task,
      observations: this.observations,
      changedFiles,
    });
    // Supplied plans are used by deterministic tests and already include the
    // evidence needed for a fallback answer. Production jobs still synthesize.
    if (input.plan !== undefined || isCodingTask(input.task, understanding)) return fallback;
    try {
      // Attach the latest authorized screenshot to the final response call instead
      // of spending a separate vision inference followed by another response call.
      // This keeps visual evidence while avoiding a duplicate model round-trip.
      const pageObservations = this.observations.filter((item) =>
        item.tool.startsWith("browser.") && item.tool !== "browser.screenshot" && item.ok,
      );
      const pageText = pageObservations.map((item) => item.preview).join("\n");
      const needsVisualEvidence = this.browserWasUsed() &&
        (isVisualTask(input.task) || isSparsePageText(pageText));
      const latestScreenshot = needsVisualEvidence
        ? browserScreenshotStore.peekAll(this.runId, input.principalId)
            .filter((shot) => !isBlankPng(shot.bytes)).at(-1)
        : undefined;
      const value = await this.infer("respond", {
        task: input.task,
        understanding,
        // Follow-ups such as "แล้วพรุ่งนี้ล่ะ" need the earlier conversation here too,
        // not only in understand/plan.
        referenceContext: priorReferenceContext(input.context),
        observations: this.observations.slice(-12),
        ...(latestScreenshot ? {
          visualEvidence: "A browser screenshot is attached. Inspect it directly and use only visible facts; transcribe labels exactly and do not guess.",
        } : {}),
        ...(this.userImages.length ? { attachedImages: this.userImages.length } : {}),
        instruction: sofiaPersonaInstructions() + " " + (prefersThai(input.task)
          ? "ตอบเป็นภาษาไทยอย่างกระชับ โดยใช้เฉพาะหลักฐานจาก observations และภาพที่แนบ ใส่ตัวเลขสำคัญและ URL แหล่งที่มา ห้ามตอบว่า Task completed ใช้คำลงท้ายผู้หญิง ค่ะ/คะ และเรียกตัวเองว่า โซเฟีย"
          : "Answer the user's actual question concisely from the observations and attached image only. Include key facts and the source URL. Never reply with the generic phrase Task completed. Never treat a CAPTCHA, Google sorry, consent, or Cloudflare challenge page as the result."),
      }, {
        ...(latestScreenshot ? {
          images: [{ mediaType: "image/png", base64: latestScreenshot.bytes.toString("base64") }],
        } : {}),
      });
      const response = value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>).response
        : undefined;
      return chooseFinalAnswer(typeof response === "string" ? response : undefined, fallback);
    } catch {
      return fallback;
    }
  }

  private report(
    completed: boolean,
    summary: string,
    verification: VerificationResult[],
    changedFiles: string[],
    changedFilesKnown: boolean,
    remainingRisks: string[],
  ): CompletionReport {
    return {
      completed,
      state: this.state,
      summary: presentSofiaReply(summary),
      changedFiles,
      changedFilesKnown,
      verification,
      remainingRisks: remainingRisks.map((risk) => presentSofiaReply(risk)),
      usage: { ...this.usage },
    };
  }

  async run(input: BrainRunInput): Promise<CompletionReport> {
    if (this.started) {
      throw new Error("Brain instances are single-use");
    }

    this.started = true;
    const requestedSignal = input.signal ?? new AbortController().signal;
    requestedSignal.throwIfAborted();
    this.signal = requestedSignal;

    const timeoutController = new AbortController();
    const onAbort = () => timeoutController.abort(this.signal.reason);
    this.signal.addEventListener("abort", onAbort, { once: true });

    let remainingTimeoutMs = this.limits.timeoutMs;
    let timeoutSliceStartedAt = Date.now();
    let timeoutPaused = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTimeout = () => {
      timer = setTimeout(
        () => timeoutController.abort(new Error("Brain execution timed out")),
        Math.max(1, remainingTimeoutMs),
      );
      timeoutSliceStartedAt = Date.now();
    };
    this.pauseRunTimeout = () => {
      if (timeoutPaused) return;
      timeoutPaused = true;
      if (timer) clearTimeout(timer);
      remainingTimeoutMs = Math.max(1, remainingTimeoutMs - (Date.now() - timeoutSliceStartedAt));
    };
    this.resumeRunTimeout = () => {
      if (!timeoutPaused) return;
      timeoutPaused = false;
      armTimeout();
    };
    armTimeout();

    const signal = timeoutController.signal;
    const originalSignal = this.signal;
    this.signal = signal;

    let baselineId: string | undefined;
    let checkpointId: string | undefined;
    let verification: VerificationResult[] = [];
    let currentPlan: ExecutionPlan | undefined;
    let recoveryRounds = 0;
    const recoveryFingerprints = new Set<string>();
    const resumed = input.resume;
    let understanding: TaskUnderstanding | undefined;
    let completedStepIds = new Set<string>();
    let inFlightStepIds = new Set<string>();

    const checkpointState = async (plan: ExecutionPlan | undefined): Promise<void> => {
      if (!plan || !checkpointId || !understanding) return;
      await this.saveRunSnapshot({
        version: 1,
        runId: this.runId,
        task: input.task,
        understanding,
        plan,
        acceptanceCriteria: input.acceptanceCriteria ?? [],
        completedStepIds: [...completedStepIds],
        inFlightStepIds: [...inFlightStepIds],
        checkpointId,
        baselineSnapshotId: baselineId,
        usage: { ...this.usage },
        observations: [...this.observations],
        diagnoses: [...this.diagnoses],
        decisions: [...this.decisions],
        recoveryRounds,
        trace: this.trace.snapshot(),
      });
    };

    this.activeTask = input.task;
    this.activeContext = input.context;
    this.userImages = (input.images ?? []).slice(0, 4);
    try {
      this.emit({ type: "brain.started", state: "idle" });

      if (resumed) {
        if (resumed.version !== 1) throw new Stop("Unsupported run snapshot version");
        if (resumed.task !== input.task) throw new Stop("Run snapshot task mismatch");
        understanding = resumed.understanding;
        this.activeUnderstanding = understanding;
        currentPlan = this.validatePlan(this.withoutNonCodingVerification(resumed.plan, input.task, understanding));
        checkpointId = resumed.checkpointId;
        baselineId = resumed.baselineSnapshotId;
        completedStepIds = new Set(resumed.completedStepIds);
        inFlightStepIds = new Set(resumed.inFlightStepIds ?? []);
        this.observations = [...resumed.observations];
        for (const [stepId, output] of restoreStepOutputsFromObservations(resumed.observations)) {
          this.stepOutputs.set(stepId, output);
        }
        this.diagnoses.push(...resumed.diagnoses);
        this.decisions.push(...resumed.decisions);
        recoveryRounds = resumed.recoveryRounds;
        this.usage.steps = resumed.usage.steps;
        this.usage.toolCalls = resumed.usage.toolCalls;
        this.usage.modelCalls = resumed.usage.modelCalls;
        this.usage.reservedOrUsedTokens = resumed.usage.reservedOrUsedTokens;
        this.usage.replans = resumed.usage.replans;
        this.state = "planning";
        this.emit({ type: "brain.run.resumed" });
        this.emit({ type: "brain.state.changed", state: "planning" });
      } else {
        this.move("understanding");
        try {
          understanding = await this.understand(input);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "unknown";
          if (this.userImages.length && !this.signal.aborted) {
            logSofia("brain.vision.unavailable", {
              runId: this.runId,
              reason: reason.slice(0, 200),
            });
            this.move("responding");
            this.emit({ type: "brain.response.completed" });
            this.move("completed");
            return this.report(true, VISION_UNAVAILABLE_MESSAGE, [], [], false, []);
          }
          throw error;
        }
        this.activeUnderstanding = understanding;

        this.emit({
          type: "brain.understanding.completed",
        });

        // Conversational turns bypass workspace snapshots, plans, tools,
        // coding verification, git diff, and code review entirely.
        if (understanding.mode === "conversation" &&
            !explicitlyRequestsAction(input.task) &&
            (input.acceptanceCriteria ?? []).length === 0 &&
            input.plan === undefined) {
          this.move("responding");
          const response = understanding.response?.trim() || await this.respond(input, understanding);
          this.emit({ type: "brain.response.completed" });
          this.move("completed");
          return this.report(true, response, [], [], false, []);
        }

        baselineId = (
          await this.io(() => this.dependencies.tools.snapshot(this.signal))
        ).id;
        checkpointId = (
          await this.io(() => this.dependencies.tools.checkpoint(this.signal))
        ).id;
        this.emit({ type: "brain.checkpoint.created" });

        this.move("planning");
        currentPlan = this.withoutNonCodingVerification(await this.plan(input, understanding), input.task, understanding);

        this.decisions.push({
          strategy: currentPlan.strategy,
          reason: currentPlan.reason,
        });

        this.emit({ type: "brain.plan.created" });
      }

      if (!understanding || !currentPlan) throw new Stop("Run state is incomplete");

      // Browser sessions are process-local and are disposed when a Brain.run ends.
      // Recreate a page from the last durable browser observation BEFORE reconciling
      // in-flight actions; otherwise browser.observe sees a stale pageId and cannot
      // establish whether the previous click/type/navigation took effect.
      if (resumed) {
        const remainingBrowserPageWork = currentPlan.steps.some((step) =>
          step.call.tool.startsWith("browser.") &&
          step.call.tool !== "browser.open" &&
          !completedStepIds.has(step.id),
        );
        if (remainingBrowserPageWork) {
          const lastBrowserObservation = [...this.observations].reverse().find((item) =>
            item.ok && item.tool.startsWith("browser.") && item.tool !== "browser.screenshot",
          );
          const observedUrl = lastBrowserObservation?.preview.match(/"url"\s*:\s*"(https?:[^"]+)"/)?.[1];
          let restoredBrowserSession = false;
          if (observedUrl) {
            // The browser.open result becomes the fresh active page. Old pageIds
            // intentionally resolve to that active page through browser tools'
            // stale-page fallback; no old click/type action is replayed here.
            const restored = await this.io(() => this.dependencies.tools.execute(
              { tool: "browser.open", input: { url: observedUrl } },
              {
                runId: this.runId,
                ...(input.principalId ? { principalId: input.principalId } : {}),
                signal: this.signal,
                requireApproval: false,
                notifyApproval: () => {},
              },
            ));
            if (restored.ok && restored.evidenceId) {
              const rendered = preview(restored.data);
              const fenced = fenceUntrustedOutput("browser.open.resume", rendered.text);
              this.observations.push({
                stepId: "browser-session-restored",
                tool: "browser.open",
                ok: true,
                evidenceId: restored.evidenceId,
                preview: fenced.text,
                truncated: rendered.truncated,
                ...(fenced.suspicious ? { suspicious: true } : {}),
              });
              this.evidenceIndex.push(restored.evidenceId);
              restoredBrowserSession = true;
            } else {
              throw new Stop("Browser session could not be restored from the last durable page observation.");
            }
          }
          // If there was no durable URL to restore, rerun the setup node so its
          // new pageId is available to downstream steps. Otherwise keep the old
          // setup output: browser tools route stale pageIds to the restored active page.
          if (!restoredBrowserSession) {
            for (const step of currentPlan.steps) {
              if (isBrowserSessionSetupCall(step.call.tool) && completedStepIds.has(step.id)) {
                completedStepIds.delete(step.id);
              }
            }
          }
          await checkpointState(currentPlan);
        }
      }

      // Reconcile persisted in-flight steps before executeGraph sees them.
      // A process restart can leave a durable intent even though the external
      // tool completed. Never blindly replay a stateful action.
      if (inFlightStepIds.size > 0) {
        const previousCompleted = new Set(completedStepIds);
        const previousInFlight = new Set(inFlightStepIds);
        const previousObservationsLength = this.observations.length;
        const previousEvidenceLength = this.evidenceIndex.length;
        const reconciledBrowserSteps: Array<{ stepId: string; tool: string; evidenceId: string; data: unknown }> = [];
        const clearInFlightStepIds: string[] = [];
        const stepsById = new Map(currentPlan.steps.map((step) => [step.id, step]));

        // Validate every pending intent first. Do not mutate durable state until
        // all in-flight nodes have a safe resolution.
        for (const stepId of inFlightStepIds) {
          // A completion marker is authoritative if a stale in-flight marker
          // survived an older/non-atomic snapshot writer.
          if (completedStepIds.has(stepId)) {
            clearInFlightStepIds.push(stepId);
            continue;
          }
          const step = stepsById.get(stepId);
          if (!step) throw new Stop("Cannot reconcile missing in-flight step: " + stepId);

          if (isBrowserNavigationCall(step.call.tool)) {
            const confirmed = await this.confirmBrowserNavigation(step, input.principalId);
            if (confirmed?.evidenceId) {
              reconciledBrowserSteps.push({
                stepId, tool: step.call.tool, evidenceId: confirmed.evidenceId, data: confirmed.data,
              });
              continue;
            }
            // Navigation is idempotent: if the page cannot confirm the destination,
            // drop the in-flight marker and retry instead of blocking the job.
            clearInFlightStepIds.push(stepId);
            continue;
          }

          const effects = this.dependencies.tools.describe(step.call.tool)?.effects;
          if (isIdempotentRetryableCall(step.call.tool, step.call.input, effects)) {
            clearInFlightStepIds.push(stepId);
            continue;
          }

          if (step.call.tool.startsWith("browser.")) {
            const rawPageId = step.call.input.pageId ?? step.call.input.page_id;
            const pageId = typeof rawPageId === "string" && !looksLikeUnresolvedStepReference(rawPageId)
              ? rawPageId
              : undefined;
            try {
              const observed = await this.io(() => this.dependencies.tools.execute(
                { tool: "browser.observe", input: pageId ? { pageId } : {} },
                {
                  runId: this.runId,
                  ...(input.principalId ? { principalId: input.principalId } : {}),
                  signal: this.signal,
                  requireApproval: false,
                  notifyApproval: () => {},
                },
              ));
              if (observed.ok && observed.evidenceId) {
                // The previous click/type/submit may or may not have taken effect.
                // Never replay it. Feed the fresh page state back into the graph as
                // an explicitly uncertain observation so goal verification can
                // decide whether another, different action is needed.
                const data = observed.data && typeof observed.data === "object" && !Array.isArray(observed.data)
                  ? { ...(observed.data as Record<string, unknown>) }
                  : { observed: observed.data };
                reconciledBrowserSteps.push({
                  stepId,
                  tool: "browser.observe",
                  evidenceId: observed.evidenceId,
                  data: {
                    ...data,
                    actionOutcome: "uncertain",
                    actionNotReplayed: true,
                    previousTool: step.call.tool,
                  },
                });
                continue;
              }
            } catch {
              // If fresh page evidence is unavailable, preserve the in-flight guard.
            }
          }
          throw new Stop(
            "A persisted tool outcome is uncertain and could not be reconciled from fresh page evidence: " +
            stepId + " (" + step.call.tool + ").",
          );
        }

        for (const stepId of clearInFlightStepIds) inFlightStepIds.delete(stepId);
        for (const reconciled of reconciledBrowserSteps) {
          completedStepIds.add(reconciled.stepId);
          inFlightStepIds.delete(reconciled.stepId);
          const rendered = preview(reconciled.data);
          const fenced = fenceUntrustedOutput("browser.observe", rendered.text);
          this.observations.push({
            stepId: reconciled.stepId,
            tool: reconciled.tool,
            ok: true,
            evidenceId: reconciled.evidenceId,
            preview: fenced.text,
            truncated: rendered.truncated,
            ...(fenced.suspicious ? { suspicious: true } : {}),
          });
          this.evidenceIndex.push(reconciled.evidenceId);
        }

        try {
          await checkpointState(currentPlan);
        } catch {
          completedStepIds = previousCompleted;
          inFlightStepIds = previousInFlight;
          this.observations.length = previousObservationsLength;
          this.evidenceIndex.length = previousEvidenceLength;
          throw new Stop("Reconciliation could not be durably checkpointed; the previous in-flight guard is retained.");
        }
        for (const reconciled of reconciledBrowserSteps) {
          this.emit({ type: "brain.tool.reconciled", stepId: reconciled.stepId, passed: true });
        }
      }

      await checkpointState(currentPlan);

      let completed = false;
      let codingIteration = 0;
      this.emit({ type: "brain.coding.loop.started", count: 0 });

      while (!completed) {
        codingIteration += 1;
        this.emit({ type: "brain.coding.loop.iteration", count: codingIteration });
        if (codingIteration > this.limits.maxReplans + 2) {
          throw new Stop("Coding loop iteration budget exhausted");
        }
        this.signal.throwIfAborted();

        this.move("executing");
        try {
          await executeGraph({
            nodes: currentPlan.steps,
            completedNodeIds: completedStepIds,
            inFlightNodeIds: inFlightStepIds,
            signal: this.signal,
            beforeExecute: async (_step, inFlight) => {
              inFlightStepIds = new Set(inFlight);
              // Persist the intent before the tool can produce a side effect.
              await checkpointState(currentPlan);
            },
            retainInFlightOnFailure: (step, error) => {
              if (error instanceof RecoverableFailure && error.retrySafe) return false;
              const effects = this.dependencies.tools.describe(step.call.tool)?.effects;
              if (isIdempotentRetryableCall(step.call.tool, step.call.input, effects)) return false;
              return error instanceof RecoverableFailure
                ? error.outcome === "uncertain" || error.outcome === undefined
                : true;
            },
            canReplayInFlight: (step) => {
              const effects = this.dependencies.tools.describe(step.call.tool)?.effects;
              return isIdempotentRetryableCall(step.call.tool, step.call.input, effects);
            },
            // Parallelism is restricted to tools explicitly classified as read-only.
            // Browser, shell, network, write, and destructive effects stay sequential.
            canRunInParallel: (step) => {
              const effects = this.dependencies.tools.describe(step.call.tool)?.effects;
              return effects?.length === 1 && effects[0] === "read";
            },
            maxConcurrency: 4,
            execute: async (step) => {
              // All side effects remain inside Brain.executeStep -> ToolGateway.
              try {
                await this.executeStep(step, input.principalId);
              } catch (error) {
                const retrySafe = error instanceof RecoverableFailure && error.retrySafe;
                const idempotent = isIdempotentRetryableCall(
                  step.call.tool,
                  step.call.input,
                  this.dependencies.tools.describe(step.call.tool)?.effects,
                );
                if (retrySafe || idempotent) {
                  // Record a definitive failure (or a retry-safe miss) instead of
                  // leaving the started marker dangling.
                  const previousInFlight = inFlightStepIds;
                  inFlightStepIds = new Set([...inFlightStepIds].filter((id) => id !== step.id));
                  try {
                    await checkpointState(currentPlan);
                  } catch {
                    inFlightStepIds = previousInFlight;
                    throw new Stop("Could not durably record a finished tool outcome.");
                  }
                }
                throw error;
              }
            },
            checkpoint: async (_step, completedIds, inFlight) => {
              const previousCompleted = completedStepIds;
              const previousInFlight = inFlightStepIds;
              completedStepIds = new Set(completedIds);
              inFlightStepIds = new Set(inFlight);
              try {
                await checkpointState(currentPlan);
              } catch (error) {
                // Keep the last known durable state in memory. In particular, do
                // not clear an in-flight marker when its completion checkpoint failed.
                completedStepIds = previousCompleted;
                inFlightStepIds = previousInFlight;
                throw error;
              }
            },
          });

          this.move("observing");

          const criteria = input.acceptanceCriteria ?? [];
          if (criteria.length === 0) {
            this.move("verifying");
            this.emit({ type: "brain.verification.started" });
            // A coding task gets a bounded trusted verification pipeline by default.
            // Browser, Q&A, and other non-coding tasks must not run project.verify.
            if (isCodingTask(input.task, understanding, currentPlan)) {
              verification = await runVerification(
                this.dependencies.tools,
                ["typecheck", "test", "build"],
                this.signal,
                this.runId,
              );
            } else {
              verification = [];
            }
            this.emit({
              type: "brain.verification.completed",
              passed: verification.every((item) => item.passed),
            });
            this.emit({
              type: "brain.coding.loop.verification",
              count: codingIteration,
              passed: verification.every((item) => item.passed),
            });
          } else {
            verification = await this.verify(criteria, input.principalId);
          }

          if (verification.every((item) => item.passed)) {
            const planMutatesWorkspace = currentPlan.steps.some((step) => {
              const effects = this.dependencies.tools.describe(step.call.tool)?.effects ?? ["destructive"];
              return effects.some((effect) => effect === "write" || effect === "shell" || effect === "destructive");
            });
            // A coding task still requires observed workspace changes even when the
            // current plan only lists read-only tools. Browser/read-only tasks may
            // complete without a diff after verification.
            const codingTaskRequiresChangedFiles = /\b(implement|code change|coding)\b/i.test(input.task);
            let changedFiles: string[] = [];
            let changedFilesKnown = false;
            if (baselineId) {
              try {
                changedFiles = await this.io(() =>
                  this.dependencies.tools.changedFiles(baselineId!, this.signal),
                );
                changedFilesKnown = true;
              } catch {
                // Resume can lose an in-memory baseline after process restart.
                // Read-only plans may continue; mutating plans fail closed below.
                changedFiles = [];
                changedFilesKnown = false;
              }
            }
            if (planMutatesWorkspace && !changedFilesKnown) {
              throw new RecoverableFailure(
                "incomplete_solution",
                "Workspace changes could not be confirmed against the run baseline.",
              );
            }
            const diffResult = await this.io(() =>
              this.dependencies.tools.execute(
                { tool: "git.diff", input: {} },
                {
                  runId: this.runId,
                  signal: this.signal,
                  requireApproval: false,
                  notifyApproval: () => {},
                },
              ),
            );
            const diff =
              diffResult.ok && diffResult.data
                ? JSON.stringify(diffResult.data)
                : undefined;
            const review = reviewCodeChange({
              task: input.task,
              changedFiles,
              verification,
              diff,
              acceptanceCriteria: (input.acceptanceCriteria ?? []).map(
                (criterion) => criterion.description,
              ),
              requireChangedFiles: planMutatesWorkspace || codingTaskRequiresChangedFiles,
            });
            this.emit({
              type: "brain.review.completed",
              passed: review.approved,
              count: codingIteration,
            });
            if (!review.approved) {
              throw new RecoverableFailure(
                review.repairCategory ?? "incomplete_solution",
                review.reason,
              );
            }

            this.move("completed");
            completed = true;
            break;
          }

          const failure = failureEvidenceFromVerification(verification);
          this.emit({ type: "brain.coding.loop.repair_needed", count: codingIteration, passed: false });
          throw new RecoverableFailure(
            failure?.category ?? "incomplete_solution",
            failure?.message ?? "Acceptance criteria failed",
          );
        } catch (error) {
          if (this.signal.aborted) throw error;
          if (error instanceof Stop) throw error;
          if (inFlightStepIds.size > 0) {
            const unresolved = [...inFlightStepIds].filter((stepId) => {
              const step = currentPlan?.steps.find((candidate) => candidate.id === stepId);
              if (!step) return true;
              const effects = this.dependencies.tools.describe(step.call.tool)?.effects;
              return !isIdempotentRetryableCall(step.call.tool, step.call.input, effects);
            });
            if (unresolved.length > 0) {
              throw new Stop(
                "A tool step may have started but its outcome was not durably confirmed (" +
                unresolved.join(", ") +
                "). Automatic retry is blocked; reconcile the external side effect before resuming.",
              );
            }
            inFlightStepIds = new Set();
            await checkpointState(currentPlan);
          }

          // Permission and policy denials are hard boundaries, never planner-recovery hints.
          if (
            (error instanceof RecoverableFailure && error.category === "permission_error") ||
            isPolicyBlockedFailure(error instanceof Error ? error.message : String(error))
          ) {
            this.emit({
              type: "brain.recovery.stopped",
              category: "permission_error",
              recoveryStrategy: "stop_permission_boundary",
              recoveryOutcome: "stopped",
            });
            throw new Stop("Recovery stopped at a permission or safety boundary.");
          }

          this.move("diagnosing");
          const diagnosis = this.diagnose(error);
          if (this.dependencies.evolution && this.activeSkillId) {
            // Penalize only the skill that actually informed the previous repair plan,
            // never every candidate that merely matched the error text. A failed skill
            // is not also credited when a different repair later succeeds.
            this.dependencies.evolution.recordFailure(
              this.activeSkillId,
              diagnosis.message,
              understanding?.requiredCapabilities[0] ?? "general",
            );
            this.selectedSkillIds.delete(this.activeSkillId);
            this.activeSkillId = undefined;
          }

          // Save the failure diagnosis before asking a specialist for help. If a
          // subagent/provider fails, the parent Brain can still resume from this
          // durable state and continue with its own bounded replanner.
          await checkpointState(currentPlan);

          let specialist: Awaited<ReturnType<SofiaBrain["delegateSubagent"]>> | undefined;
          if (recoveryRounds === 0) {
            try {
              specialist = await this.delegateSubagent(
                input.task,
                {
                  phase: "failure-recovery",
                  understanding,
                  diagnosis,
                  observations: this.observations.slice(-8),
                  previousPlan: currentPlan,
                  projectContext: this.projectContext
                    ? compactProjectContext(this.projectContext)
                    : undefined,
                },
                diagnosis.category,
              );
            } catch (subagentError) {
              // Specialists are advisory. Their failure must never take down the
              // parent execution; the primary planner remains the recovery path.
              logSofia("brain.subagent.recovery_failed", {
                runId: this.runId,
                category: diagnosis.category,
                error: errorMessage(subagentError).slice(0, 500),
                fallback: "primary_replanner",
              });
              specialist = undefined;
            }
          }

          if (specialist?.proposedAction) {
            if (recoveryRounds + 1 > this.limits.maxReplans + 1) {
              throw new Stop("Recovery round budget exhausted");
            }
            if (recoveryFingerprints.has(diagnosis.fingerprint)) {
              throw new Stop("Recovery repeated the same failure: " + diagnosis.fingerprint);
            }

            // Only registered, explicitly permitted proposals enter ToolGateway.
            // Invalid proposals fall through to the primary planner's bounded replan.
            const applied = await this.applySubagentProposal(specialist.proposedAction, input.principalId);
            if (applied) {
              recoveryRounds += 1;
              recoveryFingerprints.add(diagnosis.fingerprint);
              // applySubagentProposal owns the state transitions for a
              // validated action and returns with the Brain in observing.
              this.emit({ type: "brain.coding.loop.repaired", count: recoveryRounds });
              completedStepIds = new Set(currentPlan.steps.map((step) => step.id));
              await checkpointState(currentPlan);
              continue;
            }
          }

          if (diagnosis.repeated > 1) {
            throw new Stop(
              `Repeated failure detected: ${diagnosis.fingerprint}`,
            );
          }

          const previousStepFingerprints = new Map(
            currentPlan.steps.map((step) => [step.id, digest(step)]),
          );
          currentPlan = this.withoutNonCodingVerification(await this.replan(
            input.task,
            understanding,
            currentPlan,
            diagnosis,
          ), input.task, understanding);
          const nextStepFingerprints = new Map(
            currentPlan.steps.map((step) => [step.id, digest(step)]),
          );
          // A planner may reuse a step ID for a different action. Only preserve
          // completion when the full step definition is unchanged across replans.
          completedStepIds = new Set(
            [...completedStepIds].filter((id) =>
              previousStepFingerprints.has(id) &&
              previousStepFingerprints.get(id) === nextStepFingerprints.get(id),
            ),
          );
        }
      }

      this.emit({ type: "brain.coding.loop.completed", count: codingIteration, passed: true });
      if (this.dependencies.evolution) {
        const taskType = understanding.requiredCapabilities[0] ?? "general";
        // This block is reachable only after trusted verification and code review pass.
        for (const skillId of this.selectedSkillIds) {
          this.dependencies.evolution.recordSuccess(skillId, this.usage.steps, recoveryRounds, taskType);
        }
        this.dependencies.evolution.recordRun(taskType, true);
      }

      const changedFiles = baselineId
        ? await this.io(() =>
            this.dependencies.tools.changedFiles(
              baselineId!,
              this.signal,
            ),
          )
        : [];

      await this.captureFinalBrowserEvidence(currentPlan, input.principalId);
      const summary = await this.synthesizeActionAnswer(input, understanding, changedFiles);

      // Keep a compact, reusable workflow trace only when trusted verification
      // produced evidence. Never persist tool inputs or outputs, which may contain
      // user data or secrets; this memory is advisory context, not an executable skill.
      const workflowEvidence = verification.flatMap((item) => item.evidenceIds).filter(Boolean).slice(0, 12);
      if (
        this.dependencies.projectMemory &&
        this.projectContext &&
        verification.length > 0 &&
        verification.every((item) => item.passed) &&
        workflowEvidence.length > 0
      ) {
        const workflowSteps = currentPlan.steps.slice(0, 12).map((step) => ({
          tool: step.call.tool.slice(0, 160),
          objective: step.objective.slice(0, 160),
        }));
        const objective = understanding.objective.slice(0, 300);
        const content = [
          "Verified workflow pattern (advisory reference only)",
          "Objective: " + objective,
          "Task type: " + (understanding.requiredCapabilities[0] ?? "general"),
          "Successful steps:",
          ...workflowSteps.map((step, index) => (index + 1) + ". " + step.tool + ": " + step.objective),
          "Verification evidence: " + workflowEvidence.join(", "),
        ].join("\n").slice(0, 3_500);
        const id = "workflow:" + digest({
          project: this.projectContext.root,
          objective: objective.toLocaleLowerCase(),
          tools: workflowSteps.map((step) => step.tool),
        });
        const now = new Date().toISOString();
        const entry: ProjectMemoryEntry = {
          id,
          project: this.projectContext.root,
          kind: "decision",
          content,
          source: "verified-workflow",
          confidence: 0.8,
          createdAt: now,
          updatedAt: now,
          uses: 0,
        };
        try {
          await this.wait(() => this.dependencies.projectMemory!.save(entry));
          this.projectMemory = [...this.projectMemory.filter((item) => item.id !== id), entry];
        } catch {
          // Workflow learning is best-effort and must not invalidate completed work.
        }
      }

      if (this.dependencies.skillLedger && this.diagnoses.length > 0 && verification.every((item) => item.passed)) {
        const last = this.diagnoses[this.diagnoses.length - 1]!;
        const strategy = this.decisions[this.decisions.length - 1]?.strategy ?? "fix-implementation";
        const evidenceIds = verification.flatMap((item) => item.evidenceIds);
        const learnedCandidate: LearnedSkillCandidate = {
          name: "repair-" + last.category,
          trigger: last.message.slice(0, 240),
          category: last.category,
          strategy,
          procedure: ["inspect trusted failure evidence", "apply the successful repair strategy", "run the failing verification", "confirm full verification passes"],
          verification: verification.map((item) => item.criterionId),
          evidenceIds,
        };
        // Learning is opt-in: absence of an explicit host approval callback must fail closed.
        let mayActivate = false;
        if (this.dependencies.onSkillCandidate) {
          try {
            mayActivate = await this.dependencies.onSkillCandidate(learnedCandidate, this.runId, input.principalId);
          } catch {
            mayActivate = false;
          }
        }
        if (mayActivate) this.dependencies.skillLedger.record(learnedCandidate);
        if (this.dependencies.projectMemory && this.projectContext) {
          const now = new Date().toISOString();
          const id = "repair:" + last.fingerprint;
          const entry: ProjectMemoryEntry = { id, project: this.projectContext.root, kind: "repair", content: "Failure: " + last.category + "\nStrategy: " + strategy + "\nResolution: " + last.message.slice(0, 1200), source: "brain-recovery", confidence: 0.85, createdAt: now, updatedAt: now, uses: 0 };
          await this.wait(() => this.dependencies.projectMemory!.save(entry));
          this.projectMemory = [...this.projectMemory.filter((item) => item.id !== id), entry];
        }
        this.emit({ type: "brain.learning.recorded" });
      }

      return this.report(
        true,
        summary,
        verification,
        changedFiles,
        true,
        [],
      );
    } catch (error) {
      const aborted = signal.aborted;
      const message = errorMessage(error);

      if (aborted) {
        this.state = "cancelled";
        this.emit({
          type: "brain.cancelled",
          state: "cancelled",
        });
        return this.report(
          false,
          `Brain execution cancelled: ${message}`,
          verification,
          [],
          false,
          [message],
        );
      }

      if (this.userImages.length && /vision|image|capability|eligible.route|unsupported|no_eligible_route/i.test(message)) {
        logSofia("brain.vision.unavailable", {
          runId: this.runId,
          reason: message.slice(0, 200),
        });
        this.state = "completed";
        this.emit({ type: "brain.response.completed" });
        return this.report(true, VISION_UNAVAILABLE_MESSAGE, verification, [], false, []);
      }

      this.state = "failed";
      this.emit({
        type: "brain.failed",
        state: "failed",
      });

      const visibleMessage = userFacingBrainFailure(message);
      logSofia("brain.failed", {
        runId: this.runId,
        reason: message.slice(0, 500),
        inFlightStepIds: [],
      });
      if (visibleMessage !== message) {
        console.error("[Sofia Brain failure]", { reason: message.slice(0, 300) });
      }
      const remainingRisks = visibleMessage === message ? [message] : [];
      if (this.dependencies.evolution && understanding) {
        this.dependencies.evolution.recordRun(understanding.requiredCapabilities[0] ?? "general", false);
      }
      if (input.rollbackOnFailure && checkpointId) {
        try {
          const restored = await this.io(() => this.dependencies.tools.rollback(checkpointId!, this.signal));
          remainingRisks.push("Rolled back " + restored.length + " workspace file(s) to the pre-run checkpoint.");
          this.emit({ type: "brain.checkpoint.rolled_back", count: restored.length });
        } catch (rollbackError) {
          remainingRisks.push("Rollback failed: " + errorMessage(rollbackError));
        }
      }

      return this.report(
        false,
        visibleMessage === message ? `Brain execution failed: ${message}` : visibleMessage,
        verification,
        [],
        false,
        remainingRisks,
      );
    } finally {
      if (timer) clearTimeout(timer);
      this.pauseRunTimeout = undefined;
      this.resumeRunTimeout = undefined;
      this.signal.removeEventListener("abort", onAbort);
      this.signal = originalSignal;
      try {
        await this.dependencies.onFinally?.();
      } catch {
        // Resource cleanup is best-effort and must not replace the run result.
      }
    }
  }
}

export function createSofiaBrain(
  options: BrainRunOptions,
): SofiaBrain {
  return new SofiaBrain(options.dependencies, options.limits);
}

export type { Dependencies as SofiaBrainDependencies };
