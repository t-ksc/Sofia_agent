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


## Durable task queue foundation

`SQLiteArmyTaskStore` provides an owner-scoped durable queue in the same SQLite
database as Army definitions:

- Idempotent enqueue keyed by owner + idempotency key; reusing a key with a
  different Army or payload is rejected.
- Atomic worker claims with bounded leases and monotonically increasing attempt
  counts.
- Heartbeats extend only a live lease owned by the claiming worker.
- Expired running leases can be reclaimed by another worker; stale workers
  cannot heartbeat or finish after losing the lease.
- Completion/failure is conditional on owner, task, worker, state, and an
  unexpired lease. Task reads are owner-scoped.

This is queue/persistence infrastructure, not yet a production scheduler
integration. It does not launch Brain runs, dispatch tools, enforce nested
Army concurrency at runtime, or guarantee exactly-once external side effects.
Workers must use the existing Brain and RegistryToolGateway. Side-effecting
operations need idempotency at the operation/tool boundary before retrying.
The SQLite adapter is for a single API process/host; multi-replica scheduling
requires a shared transactional database and distributed lease semantics.
