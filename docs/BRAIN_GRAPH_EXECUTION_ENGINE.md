# Brain Graph Execution Engine

## Purpose

This change extracts the Brain's existing dependency-aware plan execution into a small deterministic graph executor. It does not add a second agent runtime or replace the existing planner, Brain loop, ToolGateway, job runtime, or checkpoint format.

## Runtime flow

1. The existing planner creates `PlanStep` nodes and dependency edges.
2. `SofiaBrain.validatePlan` continues to validate the plan against the existing tool registry and policy.
3. `executeGraph` validates graph identity, dependency references, duplicate edges, and cycles before invoking any node.
4. Nodes execute sequentially in stable topological order through the existing `SofiaBrain.executeStep` path. No graph node can call a tool implementation directly.
5. After a successful node, the Brain records its ID and invokes the existing run-snapshot checkpoint path before cancellation is observed. The current snapshot persistence path is best-effort and may swallow storage errors; therefore this milestone does not claim exactly-once side-effect recovery. A durable operation ledger and explicit idempotency/reconciliation policy remain required before automatic restart replay is considered safe.
6. The existing Brain coding loop remains responsible for verification, diagnosis, bounded replanning, and recovery.

## Resume semantics

The existing `completedStepIds` set is supplied to the graph executor. Completed nodes are skipped, and completed IDs that do not exist in the current plan are rejected. A replan must continue to use the Brain's existing step-fingerprint reconciliation before the next graph execution.

## Safety boundaries

- All side effects remain routed through `executeStep` and the existing ToolGateway, approval, policy, and sandbox controls.
- Graph execution is sequential in this milestone; parallel execution is intentionally not enabled.
- A failed node is not marked complete.
- A successful node is passed to the host checkpoint callback before an abort is surfaced. The current host snapshot writer is best-effort, so this is not an exactly-once guarantee.
- Graph validation occurs before any node side effect.
- The graph engine does not grant capabilities, bypass approvals, or make model output trusted.

## Validation

The graph tests cover stable topological ordering, malformed dependencies, cycles, duplicate IDs/edges, resume skipping, and checkpoint-before-cancellation behavior. Full repository typecheck, test, build, and CI results must pass before merge or deployment.
