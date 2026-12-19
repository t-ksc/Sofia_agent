# Brain Graph Execution Engine

## Purpose

This change extracts the Brain's existing dependency-aware plan execution into a small deterministic graph executor. It does not add a second agent runtime or replace the existing planner, Brain loop, ToolGateway, job runtime, or checkpoint format.

## Runtime flow

1. The existing planner creates `PlanStep` nodes and dependency edges.
2. `SofiaBrain.validatePlan` continues to validate the plan against the existing tool registry and policy.
3. `executeGraph` validates graph identity, dependency references, duplicate edges, and cycles before invoking any node.
4. Nodes execute sequentially in stable topological order through the existing `SofiaBrain.executeStep` path. No graph node can call a tool implementation directly.
5. Before invoking a node, the Brain persists an in-flight marker through the existing run-snapshot path. After success, it atomically advances the snapshot from in-flight to completed. If persistence fails before execution, the side effect is not started. If execution or the completion checkpoint fails, the in-flight marker is retained and automatic replay is blocked until the external outcome is reconciled.
6. The existing Brain coding loop remains responsible for verification, diagnosis, bounded replanning, and recovery.

## Resume semantics

The existing `completedStepIds` set is supplied to the graph executor. Completed nodes are skipped, and completed IDs that do not exist in the current plan are rejected. A replan must continue to use the Brain's existing step-fingerprint reconciliation before the next graph execution.

## Safety boundaries

- All side effects remain routed through `executeStep` and the existing ToolGateway, approval, policy, and sandbox controls.
- Graph execution is sequential in this milestone; parallel execution is intentionally not enabled.
- A failed node is not marked complete.
- A node intent is checkpointed before its side effect; the completion checkpoint clears the in-flight marker only after the host confirms persistence.
- Graph validation occurs before any node side effect.
- The graph engine does not grant capabilities, bypass approvals, or make model output trusted.

## Validation

The graph tests cover stable topological ordering, malformed dependencies, cycles, duplicate IDs/edges, resume skipping, and checkpoint-before-cancellation behavior. An interrupted in-flight node is never automatically replayed because its external outcome may be unknown. This is an at-most-once safety posture, not an exactly-once guarantee: operators must reconcile the external effect before manually clearing or resolving the marker. Full repository typecheck, test, build, and CI results must pass before merge or deployment.
