# Sofia Approval Contract

This document defines the canonical approval API for Sofia's Python runtime. Python + SQLite is the target implementation. TypeScript approval code is transitional compatibility code only and is not a dependency for Python approval execution.

## Authenticated endpoints

- `GET /v1/approvals` returns `{ "approvals": [...] }`.
- `POST /v1/approvals/{id}` accepts `{ "decision": "approve" | "deny", "actionHash": "<64 hex characters>" }`.

Requests require bearer authentication. The authenticated principal is derived by the server; clients cannot submit or override `principalId`.

Python retains `/v1/tool-approvals` and `/v1/tool-approvals/{id}/decision` as hidden compatibility aliases. They enforce the same canonical request body and rules.

## Pending approval representation

Each pending item contains `id`, `principalId`, `toolName`, `actionHash`, redacted `input`, `createdAt`, and `expiresAt`. The current Python store also emits `effects` and `status`. Run ID and risk metadata are not persisted yet.

Machine-readable schemas:

- `contracts/approval/approval-decision.schema.json`
- `contracts/approval/pending-approval.schema.json`

## Decision invariants

1. Owner identity comes only from bearer authentication and must match the stored owner.
2. The submitted `actionHash` must match the hash captured when the request was created.
3. Only a pending, unexpired request can transition to approved or denied.
4. Unknown, expired, wrong-owner, wrong-hash, and already-decided requests fail closed without exposing another owner's request.
5. Approval is single-use and authorizes only the exact action represented by the hash; it does not grant general tool permissions.
6. Timeout, cancellation, and process interruption never imply approval.

Python enforces owner, hash, pending state, and expiry in one atomic SQLite update under `BEGIN IMMEDIATE`. The waiting tool operation consumes an approval once and only for its original request.

## Storage and deployment boundary

The Python approval inbox is durable on a single host. Keep its SQLite database under `SOFIA_STATE_DIR` on persistent storage. Run one API/worker host for this SQLite-backed inbox; do not place it on ephemeral storage or scale it across multiple hosts. The TypeScript broker is not part of the Python approval data path, and requests are not shared between runtimes.


## Durable run checkpoints

The Python runtime persists the latest Brain state event in an owner-scoped SQLite checkpoint table. Read the checkpoint with `GET /v1/runs/{run_id}/checkpoint`; run event history remains available at `GET /v1/runs/{run_id}/events`.

A checkpoint is diagnostic state, not a serialized Python execution frame. Opening an event store does not itself mark `running` checkpoints as `interrupted`, because a second API or worker instance may share the database while the original run is still active. Durable job leases are the source of worker-liveness information. The API always returns `resumable: false`. Sofia must not replay an interrupted plan automatically because a tool may have completed an external side effect before the process stopped. Safe resume requires a future explicit reconciliation protocol with idempotency keys or proof that no side effect occurred.

Tool-call lifecycle records are appended to the owner-scoped run event stream as `tool.call` events. Each contains a step/tool identity, SHA-256 action fingerprint, deterministic per-run idempotency key, side-effect classification, and lifecycle status (`prepared`, `started`, `succeeded`, `failed`, or `unknown`). Raw tool arguments are deliberately excluded. A timeout, cancellation, or exception after execution begins is recorded as `unknown` because an external effect may already have occurred. This ledger is diagnostic evidence only: it is not yet an execution replay protocol, and no API may resume or replay from it automatically.
