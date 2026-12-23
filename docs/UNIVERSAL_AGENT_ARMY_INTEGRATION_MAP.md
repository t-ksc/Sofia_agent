# Universal Agent Army — Sofia integration map

Status: implementation boundary analysis; no new production route is enabled by this document.

## Existing primitives to reuse

The repository already contains the core building blocks that an Army implementation must compose rather than duplicate:

- `src/brain/subagents.ts`: role-based subagent requests, live tool catalog filtering, and proposal-only tool actions.
- `src/brain/subagent-coordinator.ts`: bounded concurrent fan-out, task-count limits, context-size limits, cancellation, and timeouts.
- `src/brain/coordinated-subagent-runtime.ts`: adapter from the Brain's single-subagent contract to the bounded coordinator.
- `src/brain/job-runtime.ts`: durable job lifecycle, owner key, lease/fencing metadata, cancellation, resume, and recovery.
- `src/brain/run-store.ts`: persisted Brain run snapshots.
- `src/brain/registry-tool-gateway.ts`: canonical tool registry, policy checks, capability issuance/verification, approval gates, and audit.
- `src/security/policy.ts` and `src/security/capability.ts`: fail-closed tool effects and run/principal-scoped capabilities.
- `src/api/server.ts` and `src/api/types.ts`: authenticated API keys/scopes, usage limits, run lifecycle, and owner-scoped run access.

The existing subagent role union is intentionally a small built-in set. Army roles must be user-defined data at the Army domain layer and mapped to a constrained execution profile; do not widen this union into an arbitrary permission system.

## Required implementation sequence

1. **Army application service** — add owner-scoped create/read/update/archive operations for Army and Agent definitions. Resolve the tenant/principal exclusively from authenticated API context; never accept an arbitrary tenant owner from request JSON.
2. **Persistence** — introduce a repository interface and durable implementation with unique IDs, atomic writes/transactions, schema versioning, and owner-scoped queries. Do not use process-local Maps as the source of truth.
3. **Validation bridge** — validate definitions with `sofia_army_runtime` before persistence and again before execution. Validate the complete referenced agent/army set, not only the submitted parent record.
4. **Brain adapter** — compile a requested Army plan into existing `SubagentTask` records and run it through `CoordinatedSubagentRuntime` / `BoundedSubagentCoordinator`. Preserve the existing Brain as the planner and final verifier.
5. **Tool boundary** — child agents receive only live, policy-filtered tool descriptors. All proposed actions return to the parent Brain; execution goes through the existing `RegistryToolGateway`, which re-authorizes each call and records audit evidence.
6. **Durable execution** — submit work through the existing `JobRuntime`; persist parent/child task IDs, status, budgets, checkpoints, cancellation and retry metadata. Add idempotency/fencing before retrying side-effecting actions.
7. **API exposure** — add separate Army definition endpoints and Army execution endpoints. Require explicit scopes (for example `army:read`, `army:write`, `army:run`) and enforce per-principal quotas. Never reuse `agent:run` as implicit permission to create or execute arbitrary armies.
8. **Verification** — add tests for cross-owner access denial, forged tenant IDs, duplicate IDs, stale capabilities, tool allowlist drift, cancellation, retries, budget exhaustion, restart recovery, and nested-army cycles.

## Runtime invariants

- User-defined role names, departments, tags, and capability labels are extensible metadata, not grants.
- Every child task inherits a principal and tenant boundary from the authenticated parent job.
- The planner cannot grant permissions. A requested capability must resolve to an existing registered tool and pass the central policy at execution time.
- Unknown tools and undeclared privileged effects fail closed.
- Concurrency, task count, context bytes, wall time, tokens, tool calls, and monetary spend are bounded independently.
- Side effects are never retried blindly; use idempotency keys or require reconciliation.
- Parent completion requires independent Brain verification of child outputs and acceptance criteria.
- Rattle contracts remain a separate research/proof gate; no runtime permission depends on an unverified proof.

## Current gap

The current Rust crate validates static Army/Agent definitions only. It is not yet called by the TypeScript API or Brain, does not persist definitions, and does not schedule or execute Army tasks. The first integration implementation should therefore add the application/persistence boundary and adapter to the existing bounded subagent runtime, not create a second scheduler or direct shell/browser execution path.
