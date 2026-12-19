# Brain Operation Ledger

The operation ledger is an append-only journal for tool operations executed by the
Brain graph runner. It complements run snapshots: snapshots capture resumable Brain
state, while the ledger records the lifecycle of each tool side effect.

## Lifecycle

Each operation uses a stable `operationId` within one plan attempt. Replanned steps receive a new operation ID so a later attempt cannot overwrite the prior attempt's uncertain history. Each operation follows these transitions:

```text
intent -> started -> succeeded
                  -> failed
                  -> uncertain -> reconciled
```

- `intent` is durably appended before the Brain snapshot is checkpointed and before
  the tool gateway is invoked.
- `started` is appended immediately before dispatch through the existing ToolGateway.
- `succeeded` is appended only after the tool call returns successfully.
- `failed` is available for integrations that can prove a failure without an
  ambiguous side effect. The current Brain integration conservatively records thrown
  calls as `uncertain`.
- `uncertain` means the external effect may or may not have happened. It must never
  be treated as success or automatically replayed.
- `reconciled` requires an explicit operator resolution:
  `confirmed_applied` or `confirmed_not_applied`.

## Inspection and reconciliation

`inspectOperationLedger(records)` returns the latest state per operation and marks
uncertain operations as requiring reconciliation. It is read-only: it does not execute
tools, mutate records, or decide the external state.

After an operator checks the target system (for example, whether a file exists or a
remote request was accepted), the caller may append a `reconciled` event with the
matching explicit resolution. This module deliberately does not implement an
automatic retry or claim exactly-once execution. A confirmed-not-applied resolution
is evidence for a higher-level caller to consider a retry; it is not itself a retry.

## Durability and integrity

Records are JSONL, appended and fsync'd one at a time, with owner-only directory/file
permissions (0700/0600). Each record includes a monotonically increasing sequence and
SHA-256 hash of its canonical serialized fields plus the previous record hash. Reads
validate the chain and lifecycle transitions. Concurrent appends within this process
are serialized per run.

The hash chain detects accidental or unsophisticated tampering; it is not a keyed
signature and cannot protect against an attacker who can rewrite the entire file and
recompute the chain. Cross-process locking and backup/replication are not provided.

Only run/operation/step identifiers, tool names, lifecycle status, timestamps and
resolution are recorded. Tool inputs, outputs, user prompts and credentials are
intentionally excluded.
