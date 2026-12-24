# Provider usage and budget reservations

## Implemented provider usage reporting

The runtime records provider-reported token counts and optional explicit cost metadata in an owner-scoped SQLite ledger. Run usage is available at `GET /v1/runs/{run_id}/usage`; Army job aggregation is available at `GET /v1/jobs/{job_id}/usage`. Missing provider prices remain unknown and currencies are never combined.

## Budget reservation primitive

`sofia_runtime.budget.SQLiteBudgetLedger` provides an owner-scoped, SQLite-transactional admission ledger with:

- Fixed-window request and token limits configured by trusted server code.
- Atomic reservations using `BEGIN IMMEDIATE`, so concurrent workers cannot oversubscribe a configured limit.
- Idempotent reservation IDs; reusing an ID with different reservation amounts is rejected.
- Settlement with actual token usage, returning unused reserved capacity.
- Release of active reservations after cancellation or a failure known to have occurred before provider dispatch.
- Owner-isolated snapshots and independent quotas.
- Fail-closed behavior when a caller attempts to reserve without a configured policy.

The ledger counts request units when a reservation is accepted; released reservations return request capacity. Settled reservations retain request usage and replace reserved token capacity with actual token usage.

## Important integration boundary

This module is a persistence/admission primitive only. It is **not yet connected to provider dispatch, Army worker scheduling, API policy administration, or cancellation recovery**. Until those integrations are complete, it does not enforce production model spend limits. Callers must not claim otherwise.

Currency budgets remain disabled: this repository does not yet have a trusted, versioned provider/model price registry and reliable reconciliation for ambiguous timeouts. Do not estimate currency cost from model names or treat missing cost as zero. Provider-reported costs remain observational until reservation and settlement can be reconciled safely.
