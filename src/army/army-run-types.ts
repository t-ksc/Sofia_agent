import type { ArmyDefinition, ArmyId } from "./types.js";

export type ArmyRunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export interface ArmyMemberReport {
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
  task: string;
  status: ArmyRunStatus;
  currentAgentIndex: number;
  currentJobId?: string;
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
