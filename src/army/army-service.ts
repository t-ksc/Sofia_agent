import { randomUUID } from "node:crypto";
import type {
  ArmyAgentDefinition,
  ArmyCreateInput,
  ArmyDefinition,
  ArmyId,
  ArmyRepository,
  ArmyUpdateInput,
} from "./types.js";

export interface ArmyLimits {
  maxAgentsPerArmy: number;
  maxChildrenPerArmy: number;
  maxNameLength: number;
  maxDescriptionLength: number;
  maxRoleLength: number;
  maxObjectiveLength: number;
  maxLabelsPerAgent: number;
}

const DEFAULT_LIMITS: ArmyLimits = {
  maxAgentsPerArmy: 10_000,
  maxChildrenPerArmy: 10_000,
  maxNameLength: 120,
  maxDescriptionLength: 4_000,
  maxRoleLength: 80,
  maxObjectiveLength: 2_000,
  maxLabelsPerAgent: 32,
};

export class ArmyValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArmyValidationError";
  }
}

export class ArmyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArmyConflictError";
  }
}

function requiredText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new ArmyValidationError(label + " must be a non-empty string no longer than " + max + " characters.");
  }
  return value.trim();
}

function validateAgent(agent: ArmyAgentDefinition, limits: ArmyLimits): ArmyAgentDefinition {
  if (!agent || typeof agent !== "object") throw new ArmyValidationError("Every agent must be an object.");
  const id = requiredText(agent.id, "Agent ID", 128);
  const role = requiredText(agent.role, "Agent role", limits.maxRoleLength);
  const name = requiredText(agent.name, "Agent name", limits.maxNameLength);
  const objective = requiredText(agent.objective, "Agent objective", limits.maxObjectiveLength);
  if (!Array.isArray(agent.capabilityLabels) || agent.capabilityLabels.length > limits.maxLabelsPerAgent) {
    throw new ArmyValidationError("Agent capability labels exceed the configured limit.");
  }
  const labels = agent.capabilityLabels.map((label) => requiredText(label, "Capability label", 80));
  if (new Set(labels).size !== labels.length) throw new ArmyValidationError("Agent capability labels must be unique.");
  if (agent.dependsOnAgentIds !== undefined) {
    if (!Array.isArray(agent.dependsOnAgentIds) || agent.dependsOnAgentIds.length > limits.maxAgentsPerArmy) {
      throw new ArmyValidationError("Agent dependencies exceed the configured limit.");
    }
    for (const dependencyId of agent.dependsOnAgentIds) requiredText(dependencyId, "Agent dependency ID", 128);
  }
  if (agent.modelRouteId !== undefined) requiredText(agent.modelRouteId, "Model route ID", 128);
  return {
    id, role, name, objective, capabilityLabels: labels,
    ...(agent.dependsOnAgentIds !== undefined ? { dependsOnAgentIds: [...agent.dependsOnAgentIds] } : {}),
    ...(agent.modelRouteId ? { modelRouteId: agent.modelRouteId } : {}),
  };
}

function validateDefinition(
  value: Pick<ArmyDefinition, "name" | "description" | "commanderAgentId" | "agents" | "childArmyIds">,
  limits: ArmyLimits,
): void {
  requiredText(value.name, "Army name", limits.maxNameLength);
  if (typeof value.description !== "string" || value.description.length > limits.maxDescriptionLength) {
    throw new ArmyValidationError("Army description exceeds the configured limit.");
  }
  requiredText(value.commanderAgentId, "Commander agent ID", 128);
  if (!Array.isArray(value.agents) || value.agents.length === 0 || value.agents.length > limits.maxAgentsPerArmy) {
    throw new ArmyValidationError("Army must contain between 1 and " + limits.maxAgentsPerArmy + " agents.");
  }
  const agents = value.agents.map((agent) => validateAgent(agent, limits));
  const ids = agents.map((agent) => agent.id);
  if (new Set(ids).size !== ids.length) throw new ArmyValidationError("Agent IDs must be unique within an army.");
  if (!ids.includes(value.commanderAgentId)) throw new ArmyValidationError("Commander must reference an agent in this army.");
  const byId = new Map(agents.map((agent) => [agent.id, agent] as const));
  for (const agent of agents) {
    const dependencies = agent.dependsOnAgentIds ?? [];
    if (!Array.isArray(dependencies) || dependencies.length > limits.maxAgentsPerArmy) {
      throw new ArmyValidationError("Agent dependencies exceed the configured limit.");
    }
    if (new Set(dependencies).size !== dependencies.length || dependencies.includes(agent.id)) {
      throw new ArmyValidationError("Agent dependencies must be unique and cannot include the agent itself.");
    }
    for (const dependencyId of dependencies) {
      if (!byId.has(dependencyId)) throw new ArmyValidationError("Agent dependency " + dependencyId + " is not a member of this army.");
    }
  }
  if ((byId.get(value.commanderAgentId)?.dependsOnAgentIds?.length ?? 0) > 0) {
    throw new ArmyValidationError("The commander cannot depend on another agent.");
  }
  const completed = new Set<string>();
  while (completed.size < agents.length) {
    const ready = agents.find((agent) =>
      !completed.has(agent.id) && (agent.dependsOnAgentIds ?? []).every((dependency) => completed.has(dependency))
    );
    if (!ready) throw new ArmyValidationError("Agent dependencies contain a cycle.");
    completed.add(ready.id);
  }
  if (!Array.isArray(value.childArmyIds) || value.childArmyIds.length > limits.maxChildrenPerArmy) {
    throw new ArmyValidationError("Army child references exceed the configured limit.");
  }
  for (const childId of value.childArmyIds) requiredText(childId, "Child army ID", 128);
  if (new Set(value.childArmyIds).size !== value.childArmyIds.length) {
    throw new ArmyValidationError("Child army references must be unique.");
  }
}

/**
 * Owner-scoped application service. ownerId MUST come from authenticated API
 * context, never from a request body. Capability labels are descriptive metadata;
 * execution authorization remains exclusively in RegistryToolGateway.
 */
export class ArmyService {
  private readonly limits: ArmyLimits;

  constructor(private readonly repository: ArmyRepository, limits: Partial<ArmyLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  private async validateHierarchy(ownerId: string, candidate: ArmyDefinition): Promise<void> {
    const definitions = await this.repository.list(ownerId);
    const byId = new Map(definitions.map((army) => [army.id, army] as const));
    byId.set(candidate.id, candidate);

    for (const army of byId.values()) {
      for (const childId of army.childArmyIds) {
        if (childId === army.id) throw new ArmyValidationError("An army cannot contain itself.");
        if (!byId.has(childId)) {
          throw new ArmyValidationError("Child army " + childId + " does not exist for this owner.");
        }
      }
    }

    // Iterative three-colour DFS prevents recursive stack exhaustion on deeply
    // nested user-defined hierarchies and rejects cycles before persistence.
    const state = new Map<string, 0 | 1 | 2>();
    for (const rootId of byId.keys()) {
      if (state.get(rootId) === 2) continue;
      const stack: Array<{ id: string; exiting: boolean }> = [{ id: rootId, exiting: false }];
      while (stack.length) {
        const frame = stack.pop()!;
        if (frame.exiting) {
          state.set(frame.id, 2);
          continue;
        }
        const current = state.get(frame.id) ?? 0;
        if (current === 1) throw new ArmyValidationError("Army hierarchy contains a cycle.");
        if (current === 2) continue;
        state.set(frame.id, 1);
        stack.push({ id: frame.id, exiting: true });
        const army = byId.get(frame.id);
        if (!army) continue;
        for (let index = army.childArmyIds.length - 1; index >= 0; index -= 1) {
          const childId = army.childArmyIds[index]!;
          const childState = state.get(childId) ?? 0;
          if (childState === 1) throw new ArmyValidationError("Army hierarchy contains a cycle.");
          if (childState === 0) stack.push({ id: childId, exiting: false });
        }
      }
    }
  }

  async create(ownerId: string, input: ArmyCreateInput): Promise<ArmyDefinition> {
    requiredText(ownerId, "Authenticated owner ID", 256);
    const now = new Date().toISOString();
    const army: ArmyDefinition = {
      id: requiredText(input.id, "Army ID", 128),
      name: input.name,
      description: input.description ?? "",
      commanderAgentId: input.commanderAgentId,
      agents: input.agents,
      childArmyIds: input.childArmyIds ?? [],
      schemaVersion: 1,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    validateDefinition(army, this.limits);
    if (await this.repository.get(ownerId, army.id)) throw new ArmyConflictError("Army ID already exists for this owner.");
    await this.validateHierarchy(ownerId, army);
    await this.repository.create(ownerId, army);
    return army;
  }

  async get(ownerId: string, armyId: ArmyId): Promise<ArmyDefinition | undefined> {
    requiredText(ownerId, "Authenticated owner ID", 256);
    requiredText(armyId, "Army ID", 128);
    return this.repository.get(ownerId, armyId);
  }

  async list(ownerId: string): Promise<ArmyDefinition[]> {
    requiredText(ownerId, "Authenticated owner ID", 256);
    return this.repository.list(ownerId);
  }

  async update(ownerId: string, armyId: ArmyId, input: ArmyUpdateInput): Promise<ArmyDefinition> {
    requiredText(ownerId, "Authenticated owner ID", 256);
    const current = await this.repository.get(ownerId, armyId);
    if (!current) throw new ArmyValidationError("Army not found.");
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
      throw new ArmyConflictError("Army version conflict; reload before updating.");
    }
    const next: ArmyDefinition = {
      ...current,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.commanderAgentId !== undefined ? { commanderAgentId: input.commanderAgentId } : {}),
      ...(input.agents !== undefined ? { agents: input.agents } : {}),
      ...(input.childArmyIds !== undefined ? { childArmyIds: input.childArmyIds } : {}),
      version: current.version + 1,
      updatedAt: new Date().toISOString(),
    };
    validateDefinition(next, this.limits);
    await this.validateHierarchy(ownerId, next);
    if (!(await this.repository.replace(ownerId, next, current.version))) {
      throw new ArmyConflictError("Army changed concurrently; reload before updating.");
    }
    return next;
  }

  async archive(ownerId: string, armyId: ArmyId, expectedVersion: number): Promise<void> {
    requiredText(ownerId, "Authenticated owner ID", 256);
    const parents = (await this.repository.list(ownerId)).filter((army) => army.id !== armyId && army.childArmyIds.includes(armyId));
    if (parents.length) throw new ArmyValidationError("Army is referenced by an active parent and cannot be archived yet.");
    if (!(await this.repository.archive(ownerId, armyId, expectedVersion))) {
      throw new ArmyConflictError("Army not found or changed concurrently.");
    }
  }
}

/** Stable IDs for clients that do not provide their own IDs. */
export function newArmyId(): ArmyId {
  return randomUUID();
}
