export type ArmyId = string;
export type AgentId = string;

export interface ArmyAgentDefinition {
  id: AgentId;
  /** Display and planning metadata only; never grants tool permissions. */
  role: string;
  name: string;
  objective: string;
  capabilityLabels: string[];
  /** Agent IDs in this same Army that must complete before this member starts. */
  dependsOnAgentIds?: AgentId[];
  modelRouteId?: string;
}

export interface ArmyDefinition {
  id: ArmyId;
  name: string;
  description: string;
  commanderAgentId: AgentId;
  agents: ArmyAgentDefinition[];
  childArmyIds: ArmyId[];
  /** Schema version for forward-compatible persisted definitions. */
  schemaVersion: 1;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Soft-archive marker; archived definitions remain persisted for audit/history. */
  archivedAt?: string;
}

export interface ArmyCreateInput {
  id: ArmyId;
  name: string;
  description?: string;
  commanderAgentId: AgentId;
  agents: ArmyAgentDefinition[];
  childArmyIds?: ArmyId[];
}

export interface ArmyUpdateInput {
  expectedVersion: number;
  name?: string;
  description?: string;
  commanderAgentId?: AgentId;
  agents?: ArmyAgentDefinition[];
  childArmyIds?: ArmyId[];
}

export interface ArmyRepository {
  create(ownerId: string, army: ArmyDefinition): Promise<void>;
  get(ownerId: string, armyId: ArmyId): Promise<ArmyDefinition | undefined>;
  list(ownerId: string): Promise<ArmyDefinition[]>;
  replace(ownerId: string, army: ArmyDefinition, expectedVersion: number): Promise<boolean>;
  archive(ownerId: string, armyId: ArmyId, expectedVersion: number): Promise<boolean>;
}
