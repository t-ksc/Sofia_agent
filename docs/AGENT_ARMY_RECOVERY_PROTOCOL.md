# Agent Army Crash-Recovery Protocol

Status: design contract; implementation is intentionally not enabled yet.

## Current implementation boundary

The SQLite message bus now exposes `recover_delivered(...)` for a single previously acknowledged message. It requires the inbox delivery timestamp and matching replay-guard row in the same database, checks that the replay expiry matches the signed envelope, checks the delivery/replay timestamps, and re-verifies the original HMAC and exact tenant/army/run/sender/recipient scope. It does not consume the nonce again and can recover a message after its original validity window only when the durable first-delivery receipt proves it was accepted within that window. Replay records are retained for a bounded seven-day recovery window rather than being deleted immediately at message expiry.

This method is not yet wired into the worker's checkpoint-resume path. The worker still fails closed when both a checkpoint and authenticated message delivery are present. The method is a transport primitive, not an exactly-once execution guarantee.

## Why resume remains disabled with authenticated messaging

The job checkpoint store and the Agent Message Bus currently use separate SQLite databases. A process cannot atomically commit a Brain result, an outgoing handoff, an inbox acknowledgement, and a job checkpoint across those files. Treating any one of those writes as proof that all the others committed creates a lost-message or duplicate-execution window.

The current worker therefore fails closed when it finds a checkpoint while authenticated message delivery is enabled. Do not remove that guard until the recovery protocol below is implemented and tested.

## Required identities

Every durable execution record must be scoped by the complete tuple:

- authenticated principal / tenant
- job ID and army run ID
- army ID
- agent ID
- plan identity digest
- step attempt ID

A checkpoint from another principal, job, run, army, or plan must never be reused.

## State model

Each Agent step must have a durable state machine:

1. `pending`: no execution attempt has been authorized.
2. `claimed`: one live worker lease owns the attempt.
3. `executing`: Brain execution started; external side effects may now be uncertain.
4. `result_recorded`: the exact bounded result is durably recorded.
5. `handoff_pending`: the immutable outgoing payload and idempotency key are durably recorded.
6. `handoff_published`: the message bus confirms that exact handoff is present in the outbox.
7. `completed`: the step result and all required handoff records are committed.

State transitions must be monotonic. A lease expiry after `executing` is an uncertain outcome, not permission to replay the Brain call.

## Recovery rules

- Before `executing`: a new valid lease may safely claim the step.
- At or after `executing` but before `result_recorded`: mark the attempt uncertain. Require owner reconciliation unless the Brain/tool layer can prove that every invoked operation is idempotent and carries the same stable operation key.
- At `result_recorded`: recover the exact stored result; never rerun the Agent to regenerate it.
- At `handoff_pending`: publish the exact stored payload with the exact stored idempotency key. A retry with a different payload must remain a hard error.
- At `handoff_published`: recover the original message ID and verify the immutable signed envelope and recipient scope. Do not consume the replay nonce again.
- At `completed`: skip the Agent and restore only the bounded, untrusted report context.

## Inbox acknowledgement and consumption

A message being acknowledged by the inbox is not proof that the receiving Agent completed its work. The inbox must retain a durable recipient-scoped receipt that can be recovered after restart.

A recovery read is distinct from a first delivery:
- First delivery verifies signature, tenant, army, run, sender, recipient, validity window, and consumes the replay nonce atomically with the inbox receipt.
- Recovery read is allowed only for the same already-acknowledged message and exact recipient/scope, and only when the durable receipt and replay-consumption record both exist.
- Recovery read verifies the stored signature and immutable envelope again, but does not consume the nonce a second time.
- Recovery must not extend a message's original authority, permit a new recipient, or make an unacknowledged/expired message newly deliverable.

## Storage and transaction boundary

Preferred implementation: move job checkpoints, step attempts, inbox receipts, and outbox records into one shared transactional database and commit the related state transitions in one transaction.

The current single-host SQLite adapter can implement this only if all records share the same SQLite database file and transaction. Separate SQLite files are not an acceptable substitute. Multi-host Railway execution requires a shared transactional database; local SQLite WAL is not a distributed lock or shared inbox.

If a single transaction cannot be achieved, retain explicit uncertain states and owner reconciliation. Do not claim exactly-once Brain execution.

## Tool side effects

Every tool invocation that can mutate external state must receive a stable operation ID derived from the job, step, and operation ordinal. A tool adapter may deduplicate only when it can prove the same principal, operation ID, and canonical request payload. A conflicting payload under the same operation ID is a hard error.

Read-only tools may be retried under their own bounded policy. Non-idempotent actions must not be automatically replayed after an uncertain crash.

## Required tests before enabling resume

- crash after Brain returns but before result persistence
- crash after result persistence but before outbox publish
- crash after outbox publish but before checkpoint advancement
- crash after inbox receipt commit but before recipient execution
- restart after the original message validity window
- duplicate retry with identical payload and idempotency key
- conflicting retry with same key and different payload
- wrong principal, tenant, army, run, sender, or recipient during recovery
- corrupted envelope or missing replay record
- expired worker lease while a tool side effect is in flight
- concurrent recovery attempts by two workers
- plan definition changed after checkpoint creation

Resume may be enabled only after these tests pass against the actual shared transaction backend and the Brain/tool side-effect policy is enforced. Until then, fail closed.
