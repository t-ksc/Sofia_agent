# Agent Army message identity and replay protection

Status: additive security primitive; not yet wired into the production Army worker path.

## What this module provides

- Per-agent HMAC-SHA256 signing keys with key IDs and an overlap window for rotation.
- Signatures bind tenant, army, run, sender, recipient, message ID, validity interval, and payload.
- Verification rejects altered payloads, wrong tenant/army/run/audience, unknown key IDs, expired messages, and malformed envelopes.
- `SQLiteReplayGuard` records accepted message IDs in a transaction with a unique key, so separate local worker processes sharing the same database cannot accept the same message twice.
- Replay records are retained until their signed expiry; expired records are pruned during the next consume operation.

## Integration boundary

This is message authentication, not authorization. A valid signature does not grant tools, model access, or execution rights. The receiving agent must still execute through Sofia Brain and the existing Tool Gateway, which re-authorizes every tool call.

The first replay adapter is single-host SQLite. All local workers must share the same database file. Multi-host Railway deployments require a shared transactional database adapter with the same atomic `consume_once` semantics; a process-local set is not sufficient.

The module is intentionally not enabled by default. Before wiring it into `DurableWorker._run_army`, add deployment-managed per-agent secrets, a key provisioning/rotation path, durable shared replay storage, and explicit migration/rollout tests. Never commit HMAC keys to the repository or expose them to user-defined agent prompts.

## Key rotation

For each agent, retain old verification keys while setting the new key ID as active for signing. Remove an old key only after every message signed with it has expired and all relevant workers have loaded the new keyring.

## Validation

Tests cover valid delivery, replay rejection across separate guard instances, signature tampering, tenant/army/run/recipient binding, expiry, unknown senders, and verification during key rotation. Run:

```bash
python -m pytest python/tests/test_agent_identity.py
ruff check python/sofia_runtime/agent_identity.py python/tests/test_agent_identity.py
```

Do not mark this subsystem production-ready until those tests pass and the worker integration and multi-host replay adapter are implemented.
