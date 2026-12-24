# Sofia Approval Contract

This is the shared HTTP contract for the TypeScript API approval broker and the Python runtime approval store.

## Authenticated endpoints

Both runtimes expose the same owner-scoped API:

- `GET /v1/approvals` returns `{ "approvals": [...] }`.
- `POST /v1/approvals/{id}` accepts `{ "decision": "approve" | "deny", "actionHash": "<64 hex characters>" }`.

Requests require the runtime's normal bearer authentication. The authenticated principal is derived from the credential on the server; clients cannot submit or override `principalId`.

The Python runtime retains the former `/v1/tool-approvals` and `/v1/tool-approvals/{id}/decision` paths as undocumented compatibility aliases. They use the same request body and enforcement rules as the canonical paths.

## Pending approval representation

A pending item contains:

- `id`: opaque, single-use approval identifier.
- `principalId`: authenticated owner identifier.
- `toolName`: tool requiring authorization.
- `actionHash`: opaque SHA-256 digest bound to the exact action.
- `input`: redacted preview; never treat it as executable instructions.
- `createdAt`, `expiresAt`: ISO-8601 timestamps.
- `runId`, `risk`, and `effects`: optional runtime metadata. Python currently emits `effects`; it does not yet attach a run ID or risk classification to the approval row.

The machine-readable response schema is `contracts/approval/pending-approval.schema.json`.

## Decision invariants

1. The owner is derived from bearer authentication and must match the owner stored with the request.
2. The submitted `actionHash` must exactly match the hash stored when the request was created.
3. Only a `pending` request may transition to `approved` or `denied`.
4. Expired, unknown, mismatched-owner, mismatched-hash, and already-decided requests fail closed. The API returns not-found for Python owner/hash/expiry failures to avoid disclosing another owner's requests; the TypeScript API returns its documented hash-mismatch conflict only after owner validation.
5. Approval is single-use and authorizes only the exact action represented by that hash. It does not grant general tool permissions.
6. Cancellation, timeout, and process interruption must never imply approval.

The Python store enforces owner, hash, pending status, and expiry in one atomic SQLite `UPDATE` under `BEGIN IMMEDIATE`. The TypeScript broker enforces the same decision invariants in its in-process state.

## Storage and deployment boundary

The HTTP contract is shared; the storage implementations are not yet shared. Python uses its persistent, single-host SQLite approval store. The current TypeScript broker is process-local and loses pending requests on restart. Do not assume a request created in one runtime can be listed or decided by the other runtime. A cross-runtime shared inbox requires a TypeScript SQLite adapter (or a separately designed shared transactional store) before that behavior can be claimed.

SQLite is a single-host store. Keep the database on a persistent Railway volume and run one API/worker host for this approval queue; do not place the SQLite file on an ephemeral filesystem or scale it across hosts.
