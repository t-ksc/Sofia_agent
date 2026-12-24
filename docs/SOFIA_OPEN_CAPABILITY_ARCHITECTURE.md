# Sofia Open Capability Architecture

Status: implementation foundation (not a claim of unrestricted production execution).

## Goal

Remove unnecessary global restrictions from Sofia's capability model. A tool may be
registered and discoverable without being globally enabled or globally blocked.
Actual execution is determined by an explicit, principal-scoped grant at the
capability boundary.

## Principles

1. **Capability breadth is open-ended.** New tools and capability names can be
   added without editing a central hard-coded allowlist.
2. **Authority is explicit.** A principal receives only capabilities, effects,
   and scopes granted to it. Missing grants deny execution.
3. **No privilege inheritance by accident.** A child agent receives a subset of
   its parent's grants; it cannot create authority for itself or siblings.
4. **Low-risk work stays autonomous.** Explicitly granted read operations and
   local writes can proceed without repeated prompts unless the grant requires
   approval.
5. **Consequential effects remain reviewable.** External side effects and
   destructive operations require an approval decision even when the capability
   is available. This is not a blanket block: it is an execution checkpoint.
6. **Resource limits are operational, not intelligence limits.** Agent count,
   concurrency, tokens, time, storage, and spend are configured budgets that
   can be raised by the owner and available infrastructure.
7. **Auditable decisions.** Every gateway decision should record principal,
   capability, scope, effect, decision, and reason without recording secrets.

## Implemented foundation

`python/sofia_runtime/capabilities.py` provides immutable grants, open-ended
capability names, exact principal/scope/effect matching, explicit approval
decisions, and strict parent-to-child delegation intersection.

The policy is now an optional authorization mode in the existing Python Tool
Gateway. Pass `capability_policy=...` when constructing `RegistryToolGateway`;
then each `ToolContext` must carry an authenticated `principal_id` and matching
`capability_scope`. `SofiaBrain.run` accepts `principal_id` and
`capability_scope` and propagates them to every tool call. When no capability
policy is supplied, the existing `ExecutionPolicy` behavior is unchanged.

In capability mode, explicit grants replace the global allow/deny switches for
capability availability; explicit per-tool denies still apply. Input validation,
approval handling, cancellation, timeouts, audit events, and tool-specific
sandbox/network controls remain in force. This does not silently enable any
integration: a tool must still be registered and its host adapter configured.

## Agent Army and worker identity propagation

`python/sofia_runtime/army.py` adds a bounded coordinator over the existing
`SQLiteJobStore` and `DurableWorker` execution path. Team submission validates
all agents, scopes, and requested grants before inserting the team's jobs in one
SQLite transaction. A failed batch therefore does not leave a partially-created
team.

Durable job ownership remains the authenticated owner principal for owner-scoped
job listing and cancellation. The selected agent's execution principal and
capability scope are stored in dedicated job columns, not trusted from arbitrary
task payload fields. `DurableWorker` passes those trusted fields to
`SofiaBrain.run`, and the existing Tool Gateway evaluates the agent principal
against the aggregate delegated policy returned by `AgentArmy.create_team`.
The host must inject that policy into the worker's gateway.

The Python API now exposes authenticated grant creation, revocation, and audit
history under `/v1/capabilities`. The API binds the actor to the configured
`SOFIA_API_PRINCIPAL_ID`; request bodies cannot choose the owner. Grant creation
is disabled unless the host injects a trusted `owner_capability_policy`, and
the registry intersects each requested child grant with that policy before
persisting it. Expired and revoked grants are excluded when the registry builds
a policy. Worker process count remains the deployment-level concurrency
control; the Army's async helper only bounds operations explicitly submitted
to it.

The API registry is durable, but the host must still load its current policy
with `policy_for_owner()` and inject that policy into the Tool Gateway used by
workers. Automatic live refresh/revocation during an already-running tool call
is not implemented.

## Integration sequence

- Configure every DurableWorker process with the same persistent registry path
  and its trusted owner capability policy.
- Carry the same principal and delegated grant set through Agent Army creation,
  nested armies, and worker execution.
- Expose owner-configurable concurrency and budget ceilings; never interpret
  "unlimited" as permission to exhaust infrastructure or incur unbounded cost.
- Add end-to-end tests for grant -> tool discovery -> execution -> audit ->
  revocation, plus cross-tenant and child-escalation tests.

## Non-goals

This architecture does not disable authentication, tenant isolation, sandboxing,
secret redaction, or auditability. It does not grant access to third-party
accounts, private systems, or destructive actions without the relevant owner
authorization. These controls protect the owner's authority rather than limit
the AI's reasoning or the kinds of tasks it can plan.


## Live policy refresh

`RegistryToolGateway` accepts an asynchronous
`capability_policy_provider` in addition to a static policy. When configured,
the provider is resolved immediately before each tool authorization. The API
composition installs a provider that reloads active persisted grants and merges
them with the trusted owner policy. This makes revoke/expiry effective on the
next authorization decision. Already-authorized in-flight tool calls are not
forcibly terminated; destructive and external actions still pass the approval
checkpoint.


## Agent identity and lifecycle

`SQLiteAgentDirectory` persists owner-scoped agent IDs and roles independently
from task payloads. The authenticated API exposes registration and listing at
`/v1/agents` and status changes at `/v1/agents/{agent_id}/status`. A revoked
identity is terminal; it cannot be reactivated. The owner is always taken from
the authenticated server principal, never the request body.

`AgentArmy` can register each team member in the directory before enqueuing
jobs. When a `DurableWorker` is composed with the same persistent directory,
it checks the owner/agent pair before Brain execution and denies missing, paused,
or revoked identities. API and Worker must share the same durable
`agents.sqlite3` file. This enforcement is opt-in at Worker composition time;
hosts that omit the directory do not get lifecycle enforcement and must not be
treated as production-ready for Agent Army workloads.


## Hierarchical Agent Team Orchestration

`AgentSpec.parent_agent_id` defines a directed team hierarchy. Team creation
requires exactly one root leader, validates that every member descends from that
leader, and rejects missing parents and cycles. The directory stores team and
parent relationships in SQLite; schema migration adds these columns to existing
agent databases without replacing the table.

`AgentArmy.create_team` registers the entire hierarchy in one SQLite
transaction before submitting the team's jobs through the existing atomic
`SQLiteJobStore.submit_many` operation. Team progress is computed from durable
job states and grouped by the trusted agent identity embedded in orchestration
metadata. `SQLiteJobStore.list_team` retrieves the full team job set rather
than relying on the general recent-jobs limit.

When an `AgentArmy` is injected into `create_app`, authenticated clients can
create teams through `POST /v1/teams` and inspect progress through
`GET /v1/teams/{team_id}`. The API and Army must share the same persistent
agent directory; the Army must also use the intended durable job store. Requested
agent capabilities are delegated only as a subset of the trusted owner policy.

This stage provides hierarchy and progress tracking, not dependency-aware task
scheduling or automatic result synthesis by the team leader. Those require a
separate scheduler/aggregator stage. If job insertion fails after identity
registration, the directory may retain inactive team-member records; a future
cross-store orchestration transaction or reconciliation job should clean these
up safely.


## Dependency-aware Agent Scheduler

Agent team tasks may declare a stable `task_key` and `depends_on` keys. The
scheduler validates that dependency references are unique, known, same-team,
and acyclic before enqueueing. SQLite persists dependency edges in
`sofia_job_dependencies` within the same transaction as the job batch.

Workers claim only jobs whose prerequisites have all completed. Independent
jobs remain eligible for parallel workers. If a prerequisite fails or is
cancelled, queued descendants are marked failed with an explicit dependency
error rather than remaining blocked indefinitely. Explicit single-job claims
apply the same dependency checks. Dependency scheduling does not automatically
retry uncertain executions; the existing owner reconciliation requirement
continues to apply.

Example team task definitions:

```python
AgentTask("researcher", "Research the issue", task_key="research")
AgentTask("builder", "Implement the change", task_key="build",
          depends_on=("research",))
AgentTask("reviewer", "Review the patch", task_key="review",
          depends_on=("build",))
```

Agent tasks may also set `timeout_seconds`, `retry_safe`, and `max_attempts`
(1–10). A timeout is enforced by the DurableWorker. Automatic retry is opt-in:
it requires `retry_safe=True`, uses persisted exponential backoff (capped at
60 seconds), and stops at the configured attempt limit. The default is one
attempt with no automatic retry. This flag is an explicit assertion by the task
author that repeating the operation is safe; it is not inferred from the tool
or task text. Worker lease expiry remains an uncertain outcome and is never
automatically retried, even for retry-safe jobs; it requires owner reconciliation.

Example:

```python
AgentTask(
    "builder", "Regenerate deterministic source files",
    retry_safe=True, max_attempts=3, timeout_seconds=120,
)
```

Resource-aware placement and leader result synthesis are not implemented yet.


## Agent resource and priority scheduling

Durable jobs accept an integer priority from -100 to 100 (default 0). Eligible jobs are claimed by priority descending, then creation time and job ID ascending for deterministic FIFO ordering among equal priorities. Dependency readiness and retry backoff remain mandatory gates.

Jobs may declare up to 32 required resource labels (for example, `gpu`, `cuda`, or `browser`). A `DurableWorker` advertises its trusted host labels through `worker_labels`; the SQLite claim transaction selects only jobs whose required labels are a subset of that worker's labels. A worker with no labels can still claim ordinary jobs but cannot claim resource-constrained jobs. A mismatched job remains queued for a compatible worker; it is not silently executed on an incapable host.

Priority is strict, so sustained high-priority traffic can delay lower-priority work. Resource quantity reservations (CPU/RAM/GPU memory), cluster-wide worker discovery, and starvation aging are not implemented in this increment. Resource labels are scheduling hints supplied by the authenticated owner/host configuration, not security capabilities; tool authorization remains independently enforced by the capability policy.


## Fair owner scheduling and concurrency quotas

`SQLiteJobStore` accepts `max_running_per_owner` (default 8). Both automatic
worker polling and explicit job claims enforce the limit inside the same
`BEGIN IMMEDIATE` transaction that grants the lease. A claim is refused while
the owner has reached its running-job quota; queued work remains durable.

When several owners have eligible work, the scheduler first favors the owner
with the fewest currently running jobs. Within each owner, it preserves
priority-descending and FIFO tie-breaking. Dependency readiness, retry
backoff, and worker resource-label compatibility remain required filters.
This reduces noisy-neighbor starvation without weakening per-job priority.

The quota is per owner identity in the SQLite job store, not a CPU/RAM/GPU
quantity reservation. A shared SQLite database is required for workers to
coordinate this limit; separate local databases do not provide cluster-wide
fairness. A single owner's sustained backlog can still wait behind other
owners while they have fewer running jobs. Weighted service classes, aging,
and dynamic per-owner quota APIs remain future work.


## Resource accounting and worker-pool planning foundation

`sofia_runtime.resource_pool` defines integer resource units:
`cpu_millicores`, `memory_mib`, `gpu_count`, and `gpu_memory_mib`.
`ResourceVector` validates quantities and checks capacity without floating-point
rounding. `SQLiteResourceLedger` provides transactional reservations per
worker, completion release, and an `uncertain` state that retains capacity
until a written reconciliation is accepted by an injected trusted approval verifier.

`WorkerPoolPlanner` estimates desired worker counts from queued job resource
requests, worker pool capacities, labels, current worker counts, and configured
minimum/maximum bounds. It is a planning component only: it does not spawn,
terminate, or resize Railway processes. A deployment-specific scaling adapter
must review and apply a plan.

Important integration boundary: this increment adds the durable ledger and
planner primitives, but does not yet atomically couple a reservation to
`SQLiteJobStore.claim_next/claim`. Hosts must not treat the ledger as enforced
job admission control until that integration and its concurrency tests land.
