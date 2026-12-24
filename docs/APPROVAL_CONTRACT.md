# Sofia Approval Contract

This is the shared HTTP contract for the TypeScript API approval broker and the Python runtime approval store.

## Authenticated endpoints

Both runtimes expose the same owner-scoped API:

- `GET /v1/approvals` returns `{ "approvals": [...] }`.
- `POST /v1/approvals/{id}` accepts `{ "decision": "approve" | "deny", "actionHash": "<64 hex characters>" }`.

Requests require the runtime's normal bearer authentication. The authenticated principal is derived from the credential on the server; clients cannot submit or override `principalId`.

Python retains `/v1/tool-approvals` and `/v1/tool-approvals/{id}/decision` as undocumented compatibility aliases. They use the same canonical request body and enforcement rules.

## Pending approval representation

A pending item contains `id`, `principalId`, `toolName`, `actionHash`, redacted `input`, `createdAt`, and `expiresAt`. Runtime metadata such as `runId`, `risk`, `effects`, and `status` may also be present. The Python runtime currently emits `effects` and `status`; it does not yet persist a run ID or risk classification on its approval row.

Machine-readable schemas:

- `contracts/approval/approval-decision.schema.json`
- `contracts/approval/pending-approval.schema.json`

## Decision invariants

1. Owner identity is derived from bearer authentication and must match the owner stored with the request.
2. The submitted `actionHash` must exactly match the hash stored when the request was created.
3. Only a `pending` request may transition to `approved` or `denied`.
4. Expired, unknown, mismatched-owner, mismatched-hash, and already-decided requests fail closed. Python returns not-found for owner/hash/expiry failures to avoid disclosing another owner's requests. TypeScript returns its documented hash-mismatch conflict only after owner validation.
5. Approval is single-use and authorizes only the exact action represented by that hash; it does not grant general tool permissions.
6. Cancellation, timeout, and process interruption must never imply approval.

The Python store enforces owner, hash, pending status, and expiry in one atomic SQLite `UPDATE` under `BEGIN IMMEDIATE`. The TypeScript broker enforces the same decision invariants in its in-process state.

## Storage and deployment boundary

The HTTP contract is shared; storage implementations are not yet shared. Python uses its persistent, single-host SQLite approval store. The current TypeScript broker is process-local and loses pending requests on restart. A request created in one runtime cannot currently be listed or decided by the other runtime. A cross-runtime shared inbox requires a TypeScript SQLite adapter (or another shared transactional store) before that behavior can be claimed.

SQLite is a single-host store. Keep the database on a persistent Railway volume and run one API/worker host for this approval queue; do not put the SQLite file on ephemeral storage or scale it across hosts.
