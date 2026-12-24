import type { AgentDependencies } from "../agent/types.js";
import type { BrainEvent, CompletionReport } from "../brain/types.js";
import type { ArmyService } from "./army-service.js";
import type { ArmyDefinition } from "./types.js";

export interface ArmyAgentExecutionResult {
  agentId: string;
  role: string;
  status: "completed" | "failed";
  report?: CompletionReport;
  error?: string;
}

export interface ArmyExecutionResult {
  armyId: string;
  status: "completed" | "failed";
  completedAgents: number;
  totalAgents: number;
  results: ArmyAgentExecutionResult[];
}

/**
 * Executes army members as independent Brain runs, in deterministic sequence.
 * Each Brain is constructed for the authenticated principal and all tool calls
 * remain inside the existing Brain -> RegistryToolGateway security path.
 *
 * Sequential execution intentionally avoids concurrent writes to one workspace.
 * A failed member stops the sequence; later members are not run against a
 * partially understood workspace state.
 */
export class ArmyExecutionService {
  constructor(
    private readonly armies: ArmyService,
    private readonly createBrain: NonNullable<AgentDependencies["brainFactory"]>,
    private readonly maxAgentsPerExecution = 8,
  ) {
    if (!Number.isSafeInteger(maxAgentsPerExecution) || maxAgentsPerExecution < 1 || maxAgentsPerExecution > 8) {
      throw new Error("maxAgentsPerExecution must be between 1 and 8.");
    }
  }

  async execute(
    ownerId: string,
    armyId: string,
    task: string,
    options: {
      signal: AbortSignal;
      onEvent?: (event: BrainEvent) => void;
    },
  ): Promise<ArmyExecutionResult> {
    if (!ownerId.trim()) throw new Error("Authenticated owner ID is required.");
    if (!task.trim() || task.length > 20_000) throw new Error("Task must be between 1 and 20000 characters.");
    options.signal.throwIfAborted();

    const army = await this.armies.get(ownerId, armyId);
    if (!army) throw new Error("Army not found.");
    if (army.agents.length > this.maxAgentsPerExecution) {
      throw new Error("Army exceeds the per-execution agent limit of " + this.maxAgentsPerExecution + ".");
    }

    const ordered = this.executionOrder(army);
    const results: ArmyAgentExecutionResult[] = [];
    for (const member of ordered) {
      options.signal.throwIfAborted();
      const brain = this.createBrain({
        signal: options.signal,
        principalId: ownerId,
        ...(member.modelRouteId ? { modelRouteId: member.modelRouteId } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      });
      try {
        const report = await brain.run({
          task: [
            "You are a member of the user's Sofia Agent Army.",
            "Army: " + army.name,
            "Your assigned role: " + member.role,
            "Your name: " + member.name,
            "Your objective: " + member.objective,
            member.id === army.commanderAgentId
              ? "You are the commander and execute first. Produce a concise execution plan, sequence the work, and define concrete acceptance checks for the members that follow. You cannot inspect future member results yet; do not claim to have reviewed them."
              : "Use the commander plan and prior member reports supplied in completedMembers. Focus on your assigned objective and report concrete evidence and acceptance-check results.",
            "Capability labels are descriptive metadata only; they do not grant permissions.",
            "Follow the authenticated principal's existing tool permissions, approvals, and security policy.",
            "Do not assume another Army member has completed work unless its result is included in context.",
            "User's overall task: " + task,
            "Complete only your assigned objective and report evidence, changes, and remaining risks.",
          ].join("\n"),
          context: JSON.stringify({
            armyId: army.id,
            armyVersion: army.version,
            commanderAgentId: army.commanderAgentId,
            memberAgentId: member.id,
            completedMembers: results.map((item) => ({
              agentId: item.agentId,
              status: item.status,
              summary: item.report?.summary,
              changedFiles: item.report?.changedFiles,
            })),
          }),
          principalId: ownerId,
          signal: options.signal,
        });
        results.push({ agentId: member.id, role: member.role, status: report.completed ? "completed" : "failed", report });
        if (!report.completed) break;
      } catch (error) {
        results.push({
          agentId: member.id,
          role: member.role,
          status: "failed",
          error: error instanceof Error ? error.message : "Army member execution failed.",
        });
        break;
      }
    }
    return {
      armyId: army.id,
      status: results.length === ordered.length && results.every((item) => item.status === "completed") ? "completed" : "failed",
      completedAgents: results.filter((item) => item.status === "completed").length,
      totalAgents: ordered.length,
      results,
    };
  }

  private executionOrder(army: ArmyDefinition): ArmyDefinition["agents"] {
    const commander = army.agents.find((agent) => agent.id === army.commanderAgentId);
    if (!commander) throw new Error("Army commander is not present in the current definition.");
    return [commander, ...army.agents.filter((agent) => agent.id !== commander.id)];
  }
}
