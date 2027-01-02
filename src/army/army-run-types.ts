import type { ArmyDefinition, ArmyId } from "./types.js";

export type ArmyRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface ArmyRunMember {
  armyId: ArmyId;
  armyName: string;
  agentId: string;
  agentName: string;
  role: string;
  objective: string;
  capabilityLabels: string[];
  dependsOnAgentIds: string[];
  isCommander: boolean;
  modelRouteId?: string;
}

export interface ArmyMemberReport {
  armyId: ArmyId;
  agentId: string;
  agentName: string;
  jobId: string;
  summary: string;
  completedAt: string;
}

export interface ArmyRunRecord {
  id: string;
  ownerId: string;
  armyId: ArmyId;
  /** Immutable definition snapshot so edits/archives cannot reorder an active run. */
  armySnapshot: ArmyDefinition;
  /** Immutable flattened execution plan, including nested child armies. */
  executionPlan?: ArmyRunMember[];
  task: string;
  status: ArmyRunStatus;
  currentAgentIndex: number;
  currentJobId?: string;
  /** Durable per-member completion checkpoints for bounded parallel scheduling. */
  completedMemberIndexes?: number[];
  /** Active child JobRuntime IDs keyed by immutable execution-plan index. */
  activeJobs?: Record<string, string>;
  reports: ArmyMemberReport[];
  version: number;
  createdAt: string;
  updatedAt: string;
  error?: string;
}

export interface ArmyRunRepository {
  create(record: ArmyRunRecord): Promise<void>;
  get(ownerId: string, runId: string): Promise<ArmyRunRecord | undefined>;
  list(ownerId: string): Promise<ArmyRunRecord[]>;
  listPending(): Promise<ArmyRunRecord[]>;
  replace(record: ArmyRunRecord, expectedVersion: number): Promise<boolean>;
}

export type PublicArmyRunRecord = Omit<ArmyRunRecord, "ownerId">;
