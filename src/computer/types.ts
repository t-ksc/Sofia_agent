export type ComputerSpeed = "normal" | "fastest";
export type ComputerSurfaceKind = "browser" | "desktop";
export type MouseButton = "left" | "right" | "middle";

export interface ComputerFrame {
  mimeType: "image/png" | "image/jpeg";
  bytes: Uint8Array;
  width: number;
  height: number;
  hash: string;
  capturedAt: number;
}

export interface ComputerObservation {
  url?: string;
  title?: string;
  tree: string;
  treeDelta: string;
  frame?: ComputerFrame;
  frameChanged: boolean;
}

export type ComputerAction =
  | { type: "click"; x?: number; y?: number; selector?: string; role?: string; name?: string; button?: MouseButton }
  | { type: "type"; text: string; selector?: string }
  | { type: "key"; key: string }
  | { type: "scroll"; x?: number; y?: number; dx?: number; dy?: number }
  | { type: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { type: "wait"; ms?: number; selector?: string; text?: string }
  | { type: "goto"; url: string }
  | { type: "launch"; applicationId: string }
  | { type: "tab_switch"; index: number }
  | { type: "tab_close"; index?: number };

export interface ComputerActionResult {
  action: ComputerAction;
  ok: boolean;
  verified: boolean;
  detail: string;
}

export interface ComputerBatchPlan {
  actions: ComputerAction[];
  done?: boolean;
  say?: string;
  guide?: Array<{ instruction: string; x: number; y: number; kind?: "circle" | "arrow" }>;
}

export interface ComputerPlanner {
  plan(input: {
    task: string;
    steering: readonly string[];
    observation: ComputerObservation;
    speed: ComputerSpeed;
    mode: "act" | "guide";
    signal?: AbortSignal;
  }): Promise<ComputerBatchPlan>;
}

export interface ComputerSurface {
  readonly kind: ComputerSurfaceKind;
  start(): Promise<void>;
  stop(): Promise<void>;
  capture(options?: { maxWidth?: number; quality?: number }): Promise<ComputerFrame>;
  observeTree(): Promise<{ url?: string; title?: string; tree: string }>;
  fingerprint(): Promise<string>;
  execute(action: ComputerAction): Promise<void>;
  startScreencast?(onFrame: (frame: ComputerFrame) => void): Promise<() => Promise<void>>;
}

export interface ComputerMetrics {
  taskId: string;
  steps: number;
  modelCalls: number;
  wallTimeMs: number;
  framesSent: number;
  framesSkipped: number;
  verifications: number;
  unexpectedStates: number;
  speed: ComputerSpeed;
}

export interface ComputerRecoveryEvent {
  category: string;
  actionFingerprint: string;
  evidenceFingerprint: string;
  strategy: string;
  outcome: "replanned" | "stopped" | "verified";
  attempt: number;
  at: string;
}

export interface LiveComputerSessionInfo {
  id: string;
  channelKey: string;
  principalId: string;
  owner: boolean;
  task: string;
  mode: "act" | "guide";
  status: "running" | "paused" | "takeover" | "waiting_approval" | "completed" | "failed" | "stopped";
  liveViewUrl?: string;
  metrics?: ComputerMetrics;
  recoveryEvents?: ComputerRecoveryEvent[];
  lastMessage?: string;
}

export const SAFETY_TOOL_NAMES = ["computer.send", "computer.purchase", "computer.delete"] as const;
export type SafetyToolName = (typeof SAFETY_TOOL_NAMES)[number];
