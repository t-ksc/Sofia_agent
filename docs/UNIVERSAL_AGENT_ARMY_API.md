# Universal Agent Army API

The Army API is an additive management layer over the existing Sofia API. It does not grant agents tool permissions and does not bypass Brain, RegistryToolGateway, security policy, approvals, or audit.

## Enable access

Grant the API key these scopes explicitly:

- `army:read` — list and read the caller's armies.
- `army:write` — create, update, and archive the caller's armies.
- `army:execute` — execute the caller's Army through independent Brain runs. This scope is separate and must be granted explicitly.

The owner identity is derived from the authenticated API key. Clients must not submit an owner ID.

## Endpoints

- `GET /v1/armies` — list active armies owned by the caller.
- `POST /v1/armies` — create an army.
- `GET /v1/armies/:id` — read one army.
- `PATCH /v1/armies/:id` — update an army; request body must include `expectedVersion`.
- `DELETE /v1/armies/:id` — soft-archive an army; request body must include `expectedVersion`.
- `POST /v1/armies/:id/execute` — run the commander first, then other members sequentially. Body: `{ "task": "..." }`.

Create body:

```json
{
  "id": "research-army",
  "name": "Research Army",
  "description": "Investigates assigned topics",
  "commanderAgentId": "lead",
  "agents": [
    {
      "id": "lead",
      "role": "commander",
      "name": "Research Lead",
      "objective": "Coordinate research",
      "capabilityLabels": ["planning"]
    },
    {
      "id": "analyst",
      "role": "analyst",
      "name": "Evidence Analyst",
      "objective": "Analyze supplied evidence",
      "capabilityLabels": ["research", "analysis"]
    }
  ],
  "childArmyIds": []
}
```

Capability labels and role names are descriptive metadata only. They never grant permissions or authorize tools. Execution currently creates one Brain run per Army member, in commander-first sequence, using the authenticated API principal. Every action remains subject to the existing Brain and RegistryToolGateway policy, approvals, audit, and per-key tool-call quota. Execution is limited to eight members per request and stops after the first failed member to avoid continuing against uncertain workspace state.

## Persistence and deployment

The entrypoint uses `SOFIA_ARMY_STORE_DIR` when set; otherwise it stores records under `.sofia/armies` inside the configured workspace. Set this to a persistent mounted directory in production if Army definitions must survive container replacement.

The current filesystem adapter is intended for a single API process. It uses hashed owner/army path segments, private file permissions, atomic file publication/replacement, and version checks. Do not share this filesystem adapter between multiple API replicas; use a transactional database repository with cross-process compare-and-swap before scaling horizontally.

Archiving retains the record with an `archivedAt` marker. Archived records are hidden from normal get/list operations and their IDs remain reserved.


## Execution-plan hierarchy metadata

The deterministic plan retains a per-army `army_limits` entry containing that
army’s own `max_concurrency`, `budget_units`, and nesting `depth`. Each agent
step also carries `parent_army_id` and `depth`. The legacy root-level
`max_concurrency` field remains for compatibility. A future scheduler must
enforce each army's limit independently; these plan fields describe limits and
do not themselves execute or schedule work.


## Safe retry semantics

Both `POST /v1/jobs` and `POST /v1/armies/:id/execute` accept an optional
`idempotency_key` (1–128 non-whitespace characters). Keys are scoped to the
authenticated principal. Repeating the same key with the same task and payload
returns the original durable job instead of enqueueing duplicate work. Reusing
a key for a different task or payload returns HTTP 409. Requests without a key
retain the existing create-a-new-job behavior.

This protects submission retries from creating duplicate queue entries. It does
not make external side effects exactly-once: expired worker leases remain
uncertain and require explicit owner reconciliation before requeue.

For Army jobs, the durable job row also stores a bounded checkpoint (maximum
256 KiB, 4,096 step receipts). Before each agent starts, the worker records an
in-flight step under its active lease; after the Brain returns, it records a
compact completion receipt and summary. Checkpoint writes are fenced by job
status, worker identity, and unexpired lease. Raw Brain outputs are not copied
into the checkpoint.

After a lease expires, the job is still failed and is never replayed
automatically. An authenticated owner must reconcile the uncertain in-flight
steps and explicitly confirm that those steps produced no side effects before
requeueing. Completed step receipts are preserved and skipped on continuation;
in-flight markers are cleared only as part of that explicit reconciliation.
This avoids rerunning known-completed steps while refusing to guess whether an
interrupted step performed an external action. It is still not an exactly-once
guarantee: external systems may have changed before a worker lost its lease,
and the owner must verify that state before authorizing continuation.

The API exposes this operation as `POST /v1/jobs/{job_id}/reconcile`.
It requires the normal bearer-authenticated owner identity, an explicit
`confirmed_no_side_effect: true`, and a 12–2,000 character reconciliation
note. A different principal receives the same not-found behavior as other
owner-scoped job reads.

Each successful reconciliation also appends a bounded audit receipt to the job
checkpoint: the authenticated principal ID, timestamp, explicit no-side-effect
confirmation, and operator note. Receipts are append-only (up to 64 per job);
notes are limited to 2,000 characters and the overall checkpoint remains under
256 KiB. A worker cannot manufacture a completion receipt for a step that it
did not first mark in-flight, and an existing completion receipt cannot be
overwritten.



## Durable execution integration

Army execution uses the existing `SQLiteJobStore` and `DurableWorker`, not a
second competing queue. The worker resolves the Army graph under the
authenticated principal, builds a bounded deterministic plan, runs each
commander before its specialists, and bounds specialist concurrency using the
current Army's own `max_concurrency`. All agent work still passes through the
existing Brain. The task plan carries per-army limits and hierarchy metadata for
auditing and future scheduling improvements.

The existing durable job store provides idempotent submission, worker leases,
heartbeats, cancellation, and conservative expired-lease handling. An expired
job is marked uncertain and is not automatically replayed, because external
side effects may already have occurred. This is at-least-once queue submission
with replay blocked on uncertainty, not exactly-once external execution.


## Read-only execution recovery inspection

- `GET /v1/jobs/{job_id}/recovery` returns an owner-scoped, read-only
  recovery summary. It reports completed receipts, in-flight steps that became
  uncertain after an expired lease, and the append-only reconciliation history.
- A failed job with uncertain in-flight steps is classified as
  `needs_reconciliation`; an actively running step is shown as
  `in_progress`. The response separately indicates whether the expired-lease
  case is eligible for explicit owner reconciliation and requeue. Completed
  receipts are identified as either `completed` or `agent_failed`.
- The response deliberately omits the original task, submission payload, raw
  Brain result, and internal error text. Inspection never changes job state.
  The endpoint does not authorize execution or requeue; use the separate
  owner-confirmed `POST /v1/jobs/{job_id}/reconcile` only after checking
  external systems for side effects.


## Durable Army scheduler admission

The existing `SQLiteJobStore.claim_next` now performs scheduler admission and
lease acquisition in the same SQLite `BEGIN IMMEDIATE` transaction. By
default, no more than four jobs for the same authenticated owner and root Army
may be running at once. `DurableWorker` exposes this as
`army_scheduler_max_concurrency` (1–64). Jobs for an Army already at capacity
are skipped while the scheduler considers other queued Armies and ordinary
jobs, so one busy Army does not block unrelated work. The limit is owner-scoped:
two tenants using the same Army ID do not share capacity. At submission time,
the API snapshots the expanded Army graph's per-Army limits and total
`budget_units` into the durable job payload. The worker rejects execution if
the graph has changed since submission, so a queued job cannot silently run
under a different scheduling policy.

The scheduler uses each job's snapshotted root Army `max_concurrency` (bounded
by the worker-wide ceiling) and reserves the job's expanded-plan
`budget_units` against a configurable per-owner in-flight budget capacity
(default 100,000,000 units). Reservations are acquired atomically with the
lease and released when the job leaves the running state. Jobs that cannot fit
are skipped so other eligible Armies can proceed. The budget units are
application-defined admission units, not tokens, currency, or a claim of
actual provider-cost metering.

This is a job-level admission limit, distinct from the per-Army
`max_concurrency` used for specialist execution inside one job. The
reservation is an admission ceiling, not a spend ledger. SQLite scheduling is
intended for the existing single-host worker deployment. Expired leases remain
uncertain and are not replayed automatically.

## Agent-level recovery roster

Before executing any Army member, the DurableWorker persists the deterministic
agent roster into the existing job checkpoint under its active lease. The
roster is immutable for that job: a changed Army plan is rejected rather than
silently reinterpreting prior receipts. Recovery inspection can therefore show
each planned agent as `not_started`, `in_progress`, `uncertain`,
`completed`, or `agent_failed`. This is metadata only; it does not grant permission to run,
retry, or bypass the Brain and ToolGateway. The roster is bounded to 4,096
steps and shares the existing 256 KiB checkpoint limit.
