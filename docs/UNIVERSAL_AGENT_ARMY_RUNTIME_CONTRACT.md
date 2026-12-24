# Universal Agent Army runtime contract

This document records the boundary between the Army definition/planning API and
what the current DurableWorker actually enforces. It is intentionally explicit
so callers do not mistake declarative fields for active runtime controls.

## Enforced today

- Army definitions and nested-child references are validated and stored per
  authenticated owner in SQLite.
- Nested Army graphs reject missing children and cycles.
- Execution plans expand deterministically, put each Army commander first, and
  enforce aggregate agent-count and budget-unit admission limits. Within each
  Army, declared agent dependencies are validated for missing references, self
  references, duplicates, and cycles; plans use a stable topological order.
  Capability-based allocation includes the full prerequisite dependency closure
  before selecting a specialist, and the worker executes sequentially so every
  prerequisite must complete before its dependent is started.
- DurableWorker executes the expanded plan sequentially through Sofia Brain.
  When a server-side `brain_resolver` is injected, each agent's `model_profile`
  selects an allowlisted Brain. Every selected Brain must share the exact same
  authorized `RegistryToolGateway` instance as the worker's default Brain.
- Cancellation and durable-job lease monitoring are checked between agent
  runs. Team reports are bounded before being passed to later agents.
- Successful agent steps persist owner-scoped checkpoints only while the worker
  holds a live lease. Resume validates a task fingerprint, a fingerprint of the
  complete allocated plan, the sequential completed-agent prefix, dependency
  closure, and the bounded report window. Checkpoints are capped at 256 KB;
  completed reports are not replayed as instructions. Recovery still requires
  explicit owner reconciliation before a lease-expired job can be requeued.
  The authenticated `POST /v1/jobs/{job_id}/reconcile`
  endpoint requires the owner to confirm no side effects and provide a note.
  Attempt events are separately exposed through the owner-scoped
  `GET /v1/jobs/{job_id}/attempts` endpoint.
- Automatic job retries are restricted to an explicit `SafeRetryableJobError`
  that callers may raise only when no external side effect was committed.
  Retries are capped at three total attempts with bounded backoff. Timeouts,
  permission/validation failures, unknown exceptions, and lease expiry are not
  automatically retried; uncertain outcomes require reconciliation.
- A root commander performs a bounded final supervision pass; limited rework
  and final supervision are also bounded. The durable job lifecycle completion
  is reported separately from the supervisor's `task_status` (`complete`,
  `partial`, `blocked`, or `unknown`), so a successfully executed job cannot
  silently turn an incomplete task verdict into a claim of task success. Rework
  directives use `rework_targets` with the composite `army_id` + `agent_id`;
  legacy agent-only references are accepted only when globally unambiguous. Rework, initial execution, and
  final supervision retain owner/run/agent attribution through the same Brain
  adapter path.
- Capability-based dynamic allocation keeps the root commander and selects only
  agents that explicitly declare the requested capability. When owner-scoped
  execution/rework history is available, completion rate and duration rank
  specialists only after a minimum evidence threshold; otherwise original plan
  order is preserved. Commander supervision observations are stored separately
  and excluded from execution-performance evidence. Historical metrics never
  grant permissions or change tool access.
- Provider request/token admission is enforced before each model invocation for
  composed planner and verifier providers, including profile-resolved Army
  brains. Actual provider-reported token usage settles the reservation; definite
  client rejection releases it, while ambiguous outcomes remain reserved.
  Authenticated owners can inspect their own budget and unresolved reservations.

## Declarative metadata, not runtime guarantees yet

- `max_concurrency` is currently returned as plan metadata. DurableWorker is
  sequential; it does not launch concurrent agents or enforce a concurrency
  pool from this value.
- `model_profile` is now resolved per agent when the API/worker is composed with
  a server-side `brain_resolver`. Unknown profiles fail closed, and the worker
  rejects a resolved Brain that uses a different tool gateway. Without an
  injected resolver, all profiles continue to use the default Brain. The repo's
  default `create_app` composition does not provision a profile registry or
  provider credentials automatically; the host must inject an explicit
  allowlisted resolver. Profile-specific rate/usage budgets and health checks
  remain future work.
- `budget_units` is summed into the expanded plan as an admission ceiling. The
  current worker does not yet reserve or settle invocation units at each Brain
  call; runtime enforcement remains future work.
- Currency spend caps and per-tool cost metering are not active.
  Token admission is not a currency limit: the runtime does not infer provider
  prices or claim a monetary cap. Ambiguous provider reservations require
  authoritative reconciliation and are never auto-expired.

Clients must not present concurrency or financial spend as active runtime
guarantees. Keep sequential execution until concurrency has a dedicated
 implementation and tests. Do not describe invocation units as provider spend
 or a currency budget.

## Required gates before enabling those capabilities

1. Model routing hardening: the host must inject an allowlisted server-side
   profile registry, provider availability checks, per-profile limits, and no
   client-supplied credentials. Worker-level routing and gateway identity checks
   are implemented; registry provisioning and profile-specific quotas remain.
2. Concurrency: bounded scheduler, cancellation propagation, per-owner and
   global admission limits, lease/fencing-safe result commits, and deterministic
   partial-failure semantics.
3. Currency budgeting: add a trusted, versioned provider/model price registry,
   currency-aware aggregation, idempotent cost settlement, and explicit handling
   of unknown spend after timeouts. Token quotas must never be presented as
   currency limits.
4. Recovery: reconcile unresolved reservations only against authoritative
   provider usage evidence; preserve owner scoping and never auto-release an
   ambiguous billable request.
5. Tests: exercise allocation history, provider token reservations, reconciliation,
   and each remaining gate through DurableWorker and the authenticated API,
   not only through pure plan construction.

No field in an Army definition grants tool permissions. Tool access remains
owned by the authenticated principal and the central Sofia policy gateway.
