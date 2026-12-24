# Python + Rust migration target

Python is the primary application/runtime target. Rust is a separate native core crate for deterministic, performance-sensitive primitives. The migration remains additive until parity gates pass.

## Implemented on this branch

- Typed environment policy matching Sofia's existing effect categories and conservative defaults.
- Tool registry with the `browser.navigate` compatibility alias.
- JSON-schema-subset input validation and one centralized asynchronous Tool Gateway.
- Tool permission enforcement, approval gate for writes/shell/destructive effects, immutable input snapshot, evidence IDs, and audit sink interface.
- Optional principal-scoped Capability Policy integrated into the Python Tool Gateway; Brain runs propagate principal and capability scope. Legacy ExecutionPolicy mode remains unchanged unless the host opts in.
- Bounded Brain execution with dependency-ordered plans, cancellation, timeouts, state events, and execution limits.
- Rust core crate with mirrored effect classification, SHA-256 helper, and unit tests; Python fallback remains available.
- FastAPI liveness/readiness, authenticated run endpoints, owner-scoped agent identity lifecycle (`POST/GET /v1/agents`, `PATCH /v1/agents/{id}/status`), hierarchical team orchestration (`POST /v1/teams`, `GET /v1/teams/{id}`), and capability grant/revoke/audit APIs; agent and team-job records persist in SQLite.
- Opt-in desktop host tools for screen capture, allowlisted app launch, and approved input control; authority is bound to a local host principal.
- Versioned skill package registry and verified-only skill dispatcher with trusted approval checks, bounded execution, cancellation, and trace events.
- Browser tool adapter with URL policy, bounded page operations, session cleanup, and a Playwright runtime that only launches through an explicitly verified SSRF-resistant egress proxy.

## API configuration

Set `SOFIA_API_BEARER_TOKEN` to a long random secret and optionally set `SOFIA_API_PRINCIPAL_ID` to the authenticated principal identity. Hosts that opt into capability mode must inject a `CapabilityPolicy` into `RegistryToolGateway` and pass the authenticated principal plus scope into `SofiaBrain.run`; do not construct grants from untrusted request fields. Configure the model with `SOFIA_MODEL_BASE_URL`, `SOFIA_MODEL_API_KEY`, and `SOFIA_MODEL_NAME`. The API does not create desktop, browser, or shell capabilities by default; the host must explicitly compose a policy-controlled `RegistryToolGateway`. Check `GET /ready` before sending tasks. `GET /health` is liveness only.

Example:

```bash
curl -X POST http://localhost:8000/v1/runs \
  -H "Authorization: Bearer $SOFIA_API_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"task":"Summarize the current project status"}'
```

## Agent identity lifecycle

Agent identities are registered under the authenticated `SOFIA_API_PRINCIPAL_ID`; request bodies cannot choose an owner. Statuses are `active`, `paused`, and terminal `revoked`. Team creation requires an injected `AgentArmy` backed by the same persistent job store and agent directory. A team has exactly one root leader; all other members must descend from it without cycles. Requested per-agent capabilities are intersected with the trusted owner policy. AgentArmy can register identities when constructed with the same `SQLiteAgentDirectory` used by the Worker. To enforce lifecycle at execution time, construct every DurableWorker with that directory pointed at the same persistent `agents.sqlite3` file; missing, paused, and revoked agent identities are denied before Brain execution. Keep this SQLite file on the persistent Railway volume and do not use separate ephemeral copies for API and workers.

## Still to port / verify

Complete API/SDK route parity, production model-provider adapters, the full Brain graph/replanning/verifier/recovery pipeline, checkpoint resume, production-grade egress proxy and Playwright integration, OS-specific desktop drivers, Telegram/Discord transports and private delivery, rate limiting/deduplication, durable encrypted audit persistence, isolated process/container sandbox, complete skills compatibility, Docker/Railway deployment and operational smoke tests.

## Run locally

```bash
python -m venv .venv
. .venv/bin/activate
python -m pip install -e '.[dev]'
pytest
uvicorn sofia_runtime.app:app --app-dir python --reload
```

Rust core:

```bash
cargo test --manifest-path rust/sofia_core/Cargo.toml
```

Do not switch Railway or remove TypeScript until all current capabilities have equivalent tests and the staging deployment passes.

### Job supervision and safe recovery

Use `JobSupervisor` to inspect owner-scoped jobs whose worker lease expired.
An expired running job is marked failed with an uncertain-outcome reason and is
never replayed automatically. Before calling `recover`, an authorized owner
must inspect the target system, confirm that no side effect occurred, and record
a meaningful reconciliation note. This is intentionally conservative: the
supervisor does not infer that a timeout means an operation did not happen.

```python
from sofia_runtime.supervisor import JobSupervisor

supervisor = JobSupervisor(job_store)
report = await supervisor.inspect(owner_principal_id=owner_id)
# After independently verifying no external side effect:
await supervisor.recover(
    job_id,
    owner_principal_id=owner_id,
    confirmed_no_side_effect=True,
    reconciliation_note="Verified deployment provider shows no deployment created.",
)
```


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

Resource-aware placement now includes per-job CPU millicore, memory MiB, GPU count, and GPU-memory MiB requirements. Configure each DurableWorker with a trusted `worker_capacity=ResourceVector(...)`; claims reserve capacity in the same SQLite transaction that grants the job lease. Explicit claims use the same enforcement. Completion and retry release active reservations; lease expiry changes reservations to uncertain and keeps capacity consumed until owner-confirmed no-side-effect reconciliation. Workers on the same physical host must share one stable `resource_pool_id` so their reservations consume a common capacity budget; different hosts use different IDs. The default pool ID is the worker ID, which is suitable only when each worker ID represents an isolated resource budget. The worker-pool planner remains advisory and does not spawn or terminate processes. Leader result synthesis is not implemented yet.

## Durable retries and execution deadlines

Each durable job supports a bounded execution deadline and opt-in retry policy.
Retries require `retry_safe=True`, are limited to 1–10 total attempts, and use
persisted exponential backoff capped at 60 seconds. Default behavior is one
attempt. A timeout is treated as a failure; it is retried only when the task
author explicitly asserts repeat safety. Worker lease expiry is different:
its outcome is uncertain and is never retried automatically, even when the
job is marked retry-safe. Use owner reconciliation after checking external
systems for side effects.

## Agent liveness and supervision

The durable Agent Directory records an owner-scoped heartbeat for each active
agent. DurableWorker refreshes that heartbeat while an agent job is running.
Pausing or revoking an agent prevents subsequent heartbeats; a running worker
signals cooperative cancellation when its next heartbeat is rejected.

Inspect health without changing lifecycle state:

```python
from sofia_runtime.supervisor import JobSupervisor

supervisor = JobSupervisor(
    job_store,
    agent_directory=agent_directory,
    stale_after_seconds=90,
)
health = await supervisor.inspect_agents(owner_principal_id="owner-123")
```

Health is reported as `healthy`, `stale`, `not_seen`, `paused`, or
`revoked`. A never-started agent is `not_seen`, not falsely marked stale.
The supervisor does not automatically restart, resume, or reassign agents.


## Agent resource and priority scheduling

Durable jobs accept an integer priority from -100 to 100 (default 0). Eligible jobs are claimed by priority descending, then creation time and job ID ascending for deterministic FIFO ordering among equal priorities. Dependency readiness and retry backoff remain mandatory gates.

Jobs may declare up to 32 required resource labels (for example, `gpu`, `cuda`, or `browser`). A `DurableWorker` advertises its trusted host labels through `worker_labels`; the SQLite claim transaction selects only jobs whose required labels are a subset of that worker's labels. A worker with no labels can still claim ordinary jobs but cannot claim resource-constrained jobs. A mismatched job remains queued for a compatible worker; it is not silently executed on an incapable host.

Priority is strict, so sustained high-priority traffic can delay lower-priority work. Resource quantity reservations (CPU/RAM/GPU memory), cluster-wide worker discovery, and starvation aging are not implemented in this increment. Resource labels are scheduling hints supplied by the authenticated owner/host configuration, not security capabilities; tool authorization remains independently enforced by the capability policy.

## Capability-aware automatic agent scheduling

Tasks may leave `agent_id` empty to request automatic assignment. Sofia ranks
eligible team members by role affinity, current queued/running workload, and
stable agent ID. It enforces the task's maximum load, required labels, and
delegated capability/scope/effect requirements before the durable job is queued.
An explicit `agent_id` is preserved, but the same capability and load checks
still apply.

```python
from sofia_runtime.army import AgentTask
from sofia_runtime.capabilities import Effect

task = AgentTask(
    agent_id="",
    task="Implement the Python API",
    capability_scope="repo-main",
    required_capabilities=("code.write",),
    required_effects=(Effect.WRITE,),
    required_labels=("python",),
    preferred_role="Developer",
    max_agent_load=8,
)
```

Scheduling is deterministic and bounded. It does not grant permissions, start
agents, override dependency ordering, or automatically retry failed jobs.
The durable worker and capability gateway remain the enforcement points.

## Dependency-aware orchestration status

Team tasks can be linked with `task_key` and `depends_on`. The durable job
store atomically persists the dependency graph, releases dependent jobs only
after prerequisites complete, and marks descendants failed when a prerequisite
fails or is cancelled. The team status response also reports:

- `ready_queued`: queued jobs whose prerequisites are complete.
- `waiting_dependencies`: queued jobs waiting for one or more prerequisites.
- `failed_dependencies`: queued jobs whose prerequisites failed (normally
  transitioned to failed by the durable queue's dependency propagation).
- `dependency_details`: owner-scoped readiness details for each dependent job.

This is observability, not a retry or reassignment policy. Uncertain worker
outcomes remain blocked pending explicit reconciliation; external or destructive
side effects are never replayed automatically.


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

## Side-effect-aware failure recovery

`sofia_runtime.recovery.RecoveryAdvisor` classifies explicit failure evidence
into a conservative recovery proposal. It distinguishes confirmed absence of
side effects, confirmed effects, and unknown outcomes. Unknown outcomes require
external reconciliation; confirmed effects can continue only from a verified
checkpoint; permanent permission/validation failures are not retried. A
transient failure can propose a bounded retry only when the job was explicitly
declared retry-safe. An unavailable agent can be proposed for reassignment only
when no side effect is confirmed and the task is retry-safe.

`JobSupervisor.advise_recovery` exposes this advice only to the owning
principal and only for failed jobs. It is read-only: it does not requeue,
reassign, compensate, or execute work. Every proposal requires owner approval.
The existing durable queue remains responsible for bounded retry rules and
explicit reconciliation before uncertain jobs can be replayed.


### Recovery advice API

When the durable AgentArmy is configured, the authenticated owner can request
read-only recovery advice for a failed job:

```http
POST /v1/jobs/{job_id}/recovery-advice
Authorization: Bearer <owner-token>
Content-Type: application/json

{"effect_state": "unknown", "failed_agent_unavailable": false}
```

The owner identity is taken from trusted API configuration; request bodies cannot
override it. Unknown side-effect state is the default. The API deliberately does
not accept a client assertion that a checkpoint exists: checkpoint availability
must be verified by a trusted server-side checkpoint store before resume advice
can be offered. Cross-owner and nonexistent jobs both return 404. This endpoint
only returns a proposal; every proposal requires owner approval and no job state
is changed, retried, reassigned, or executed.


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

Per-job reservations are now coupled to `SQLiteJobStore.claim_next/claim` in
the same SQLite transaction as the job lease. Active reservations are released
when the worker finalizes a job or schedules a retry. Lease expiry marks the
reservation uncertain and retains its capacity until the owner reconciliation
path explicitly confirms no side effect. The standalone ledger remains useful
for independent integrations, but the job store's reservation table is the
admission-control source of truth for durable jobs.


### Supervisor health and interruption inspection API

Authenticated owner-only inspection endpoints are available when AgentArmy is
configured:

- `GET /v1/supervisor/jobs` lists only the configured owner's interrupted jobs
  whose worker lease expired with an uncertain execution outcome.
- `GET /v1/supervisor/agents` reports each registered agent's lifecycle status,
  last heartbeat age, and health classification (`healthy`, `stale`, `not_seen`,
  `paused`, or `revoked`).

Both endpoints are read-only. They do not restart agents, requeue jobs, or infer
that a missing heartbeat proves a process has stopped. Lease-expired jobs remain
failed pending explicit owner reconciliation; agent heartbeat health is a
signal for operator review, not an automatic failover trigger.


### Per-worker resource reservations

A job may declare resource requirements in an AgentTask or direct job submission:

```python
from sofia_runtime.resource_pool import ResourceVector
from sofia_runtime.worker import DurableWorker

worker = DurableWorker(
    store, brain,
    worker_id="gpu-worker-process-1",
    # Reuse one stable pool ID across all worker processes on this host.
    resource_pool_id="gpu-host-1",
    worker_capacity=ResourceVector(
        cpu_millicores=4000, memory_mib=8192,
        gpu_count=1, gpu_memory_mib=16384,
    ),
)
```

The authenticated team API accepts a `resource_requirements` object with only
`cpu_millicores`, `memory_mib`, `gpu_count`, and `gpu_memory_mib`.
All quantities are non-negative integers. If no capacity is configured, the
worker has zero declared capacity and can claim only jobs with zero resource
requirements. Capacity accounting is transactional in the same SQLite database
as jobs; all workers must share that database for durable queue coordination.
Expired leases retain uncertain reservations until owner reconciliation proves
that the old execution had no side effect. This accounting does not measure
actual host usage and does not itself autoscale Railway processes.


## Worker lifecycle registry

`sofia_runtime.worker_lifecycle.SQLiteWorkerPoolManager` persists pool
definitions and worker process state in SQLite. Register a pool before its
workers, then register each process with a capacity and labels that are subsets
of the pool configuration:

```python
from sofia_runtime.resource_pool import ResourceVector, WorkerPoolSpec
from sofia_runtime.worker_lifecycle import SQLiteWorkerPoolManager

manager = SQLiteWorkerPoolManager("data/workers.sqlite3")
manager.upsert_pool(WorkerPoolSpec(
    pool_id="cpu",
    capacity=ResourceVector(cpu_millicores=8000, memory_mib=16384),
    min_workers=1,
    max_workers=8,
    labels=frozenset({"python", "browser"}),
))
manager.register_worker(
    worker_id="cpu-process-1",
    pool_id="cpu",
    capacity=ResourceVector(cpu_millicores=2000, memory_mib=4096),
    labels=("python",),
)
manager.heartbeat(worker_id="cpu-process-1")
```

Lifecycle states are `starting`, `active`, `draining`, `stopped`, and
`unhealthy`. A worker in `draining` cannot heartbeat back into active state;
it must finish its drain/stop cycle. `mark_stale()` flags missing heartbeats as
unhealthy, but does not kill or restart a process and does not release uncertain
job reservations. A stopped or unhealthy worker ID can be registered again for
a new process incarnation. Pool status reports configured bounds and counts by
state. This registry is observability/control-plane state only: process launch,
termination, health probes beyond heartbeat, and Railway autoscaling still
require an explicit deployment adapter.
