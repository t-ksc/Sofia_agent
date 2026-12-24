# Agent Army message identity and replay protection

Status: implemented as an opt-in single-host transport; not production-ready for multi-host Railway.

## What is implemented

- Per-agent HMAC-SHA256 signing keys with key IDs and an overlap window for rotation.
- Signatures bind tenant, root army, run, sender, recipient, message ID, validity interval, and payload; inbox reads are restricted to the expected previous agent and checked against the signed sender identity.
- SQLiteAgentMessageBus persists signed messages in an outbox/inbox table and delivers them to the intended recipient.
- A deterministic idempotency key prevents duplicate outbox rows when a worker retries the same handoff.
- Invalid or corrupt inbox records are quarantined so they cannot block later valid messages; a missing expected handoff makes the Worker fail closed.
- SQLiteReplayGuard atomically consumes message IDs across local worker processes sharing the same SQLite database.
- DurableWorker._run_army sends each agent's bounded summary to the next agent and verifies the received envelope before adding it to that agent's task context.
- Worker messaging is opt-in. When no keyring secret is configured, the existing bounded untrusted-summary handoff remains in place.
- Agent IDs must be globally unique within an expanded army plan when authenticated messaging is enabled.

## Deployment configuration

Provision SOFIA_AGENT_MESSAGE_KEYRING_JSON as a deployment secret. Never commit this value to GitHub, log it, or expose it to agent prompts.

The JSON value has this structure; every value shown below is illustrative and the base64 value must decode to a unique random secret of at least 32 bytes:

~~~json
{
  "agents": {
    "researcher-01": {
      "active_key_id": "v1",
      "keys": {
        "v1": "BASE64_ENCODED_RANDOM_SECRET"
      }
    },
    "builder-01": {
      "active_key_id": "v1",
      "keys": {
        "v1": "ANOTHER_BASE64_ENCODED_RANDOM_SECRET"
      }
    }
  }
}
~~~

The keyring must include every agent ID that can send or receive an authenticated handoff in the expanded plan. Keep agent IDs unique across nested armies. During rotation, retain old key IDs for verification and switch only the active signing key.

## Security and deployment boundary

A valid signature authenticates the sender and message scope; it does not grant tools, model access, or execution rights. Every tool call still passes through Sofia Brain and the existing Tool Gateway, including owner authorization, policy, approval, and audit controls.

The current bus and replay guard use a shared local SQLite file. They support multiple worker processes on one host, not multiple Railway hosts with independent disks. Do not enable multi-replica execution with this adapter. Before scaling horizontally, replace it with a shared transactional database implementation that atomically persists the inbox/outbox state and replay consumption.

Delivery is fail-closed: corrupt, expired, mismatched, unknown-key, tampered, or replayed envelopes are rejected. Replay consumption and inbox acknowledgement now share one SQLite BEGIN IMMEDIATE transaction. If the process fails before commit, both the replay record and delivery acknowledgement roll back together; if commit succeeds, both are durable. This closes the prior local crash window. The guarantee is limited to the same SQLite database file and does not provide cross-host coordination.

## Validation

Run from the python/ directory:

~~~bash
python -m pytest tests/test_agent_identity.py tests/test_agent_message_bus.py
ruff check sofia_runtime/agent_identity.py sofia_runtime/agent_message_bus.py tests/test_agent_identity.py tests/test_agent_message_bus.py
~~~

Do not mark this subsystem production-ready until tests pass, Railway secrets are provisioned, the single-host versus multi-host deployment topology is confirmed, and restart/concurrency recovery tests are complete.


## Dependency-aware capability allocation

Agent definitions may declare `depends_on_agent_ids` within the same army. The commander is the root prerequisite and cannot itself depend on another agent. Definitions reject missing, duplicate, self-referential, and cyclic dependencies. Execution plans use a deterministic topological order so prerequisites appear before dependent agents.

Capability allocation includes the complete prerequisite closure for every selected specialist. Dependencies count against the configured agent limit and are retained in execution order; if the limit cannot fit a specialist and its prerequisites, that specialist is omitted. Performance metrics only rank agents with matching declared capability labels and never override dependency requirements or permissions. The worker passes prerequisite IDs into each agent's task context and runs the plan sequentially, so a dependent agent is not started before its prerequisites have completed in the plan.


## Durable job checkpoints

Army progress checkpoints are stored in the jobs database, scoped to the authenticated principal, bounded to 256 KB, and writable only while the calling worker owns a non-expired lease. The plan identity includes agent roles, objectives, capabilities, dependencies, and model profiles; a changed plan invalidates the checkpoint and requires owner review. Completed-agent reports are treated as untrusted reference data and are checked against the recorded completed-agent set before reuse.

Checkpoint resume is currently disabled when authenticated message-bus delivery is active. Inbox replay recovery must be made idempotent across worker restarts before combining those two modes. Do not enable that combination by bypassing replay protection.
