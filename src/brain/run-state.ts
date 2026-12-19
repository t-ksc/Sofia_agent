import type {
  Diagnosis,
  ExecutionPlan,
  Observation,
  TaskUnderstanding,
  AcceptanceCriterion,
} from "./types.js";
import type { ExecutionTraceEntry } from "./execution-trace.js";

export interface BrainRunUsageSnapshot {
  steps: number;
  toolCalls: number;
  modelCalls: number;
  reservedOrUsedTokens: number;
  replans: number;
}

export interface BrainRunSnapshot {
  version: 1;
  runId: string;
  task: string;
  understanding: TaskUnderstanding;
  plan: ExecutionPlan;
  acceptanceCriteria: AcceptanceCriterion[];
  completedStepIds: string[];
  /** Persisted before a tool side effect; non-empty values require manual reconciliation after interruption. */
  inFlightStepIds?: string[];
  checkpointId: string;
  baselineSnapshotId?: string;
  usage: BrainRunUsageSnapshot;
  observations: Observation[];
  diagnoses: Diagnosis[];
  decisions: Array<{ strategy: ExecutionPlan["strategy"]; reason: string }>;
  recoveryRounds: number;
  trace: ExecutionTraceEntry[];
}
