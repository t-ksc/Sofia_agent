# Sofia Autonomous Development Ledger

The Python runtime now has a durable proposal and execution ledger at
`python/sofia_runtime/development.py`.

## Lifecycle

`proposed -> queued -> running -> completed|failed`

A proposal is approval-gated by default. Only the authenticated owner can approve
or reject their own proposal. Workers can claim only queued tasks and must hold
the current worker lease to finish or fail a task. Expired leases return to the
queue so a crashed worker does not strand work.

## Safety and reliability properties

- Owner-scoped records and owner-scoped listing.
- Idempotency keys prevent duplicate proposals from repeated scans.
- Risk labels support prioritization; high-risk work is never silently approved.
- Explicit approval is required by default before a worker can claim a proposal.
- Worker leases prevent unrelated workers from completing each other's tasks.
- Result payloads and failure summaries are persisted for later review.
- This ledger does not execute shell commands, modify Git refs, merge PRs, or deploy.
  Those capabilities must be connected through separately audited adapters and
  must preserve approval requirements for consequential changes.

## Storage and deployment

SQLite is intended for a single Railway service instance with the database on a
persistent volume. Multi-replica deployments must use a shared transactional
database before enabling multiple workers.

## Next integration steps

1. Compose the store into the FastAPI application lifespan.
2. Add authenticated owner-only proposal, approval, and status endpoints.
3. Connect repository signal discovery to proposal creation.
4. Connect a bounded worker to approved tasks only.
5. Add end-to-end tests against the actual repository adapter and isolated runner.
