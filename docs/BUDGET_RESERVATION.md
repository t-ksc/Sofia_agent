# Provider usage and budget reservations

## Provider usage reporting

The runtime records provider-reported token counts and optional explicit cost metadata in an owner-scoped SQLite ledger. Run usage is available at `GET /v1/runs/{run_id}/usage`; Army job aggregation is available at `GET /v1/jobs/{job_id}/usage`. Missing provider prices remain unknown and currencies are never combined.

## Budget enforcement at the provider boundary

The API now attaches the owner-scoped budget ledger to every composed Brain planner and verifier provider, including profile-resolved Army brains. Before each model invocation, the provider requests a reservation. The reservation covers the configured completion-token cap plus a conservative prompt upper bound based on UTF-8 message bytes and framing overhead. A successful response settles against provider-reported total tokens (or the sum of reported input/output tokens). Unused reserved capacity is returned by settlement.

- `GET /v1/budget` returns the authenticated owner's current fixed-window budget snapshot.
- `PUT /v1/budget` configures `window_seconds`, `max_requests`, and `max_tokens` for the authenticated owner.
- `GET /v1/budget/reservations` lists only that authenticated owner's unresolved reservations; `older_than_seconds` and `limit` bound the inspection.
- Request and token reservations use SQLite `BEGIN IMMEDIATE` transactions to prevent concurrent oversubscription.
- A default unlimited policy is installed atomically on first provider use for backward compatibility; it never overwrites an owner-configured policy.
- Definite non-retryable HTTP client rejections release the reservation.
- Timeouts, transport failures, server errors after retries, malformed responses, and successful responses without usage metadata retain the reservation. The provider may have processed a billable request, so capacity is not silently returned when the outcome is ambiguous.
- A reservation that cannot be settled due to a ledger error remains active and is logged for reconciliation.

The API budget routes are authenticated and derive the owner from the bearer-token principal; callers cannot submit another owner ID.

## Operational limits

This is token/request admission control, not a currency spend cap. No model pricing is inferred. Currency budgets remain disabled until a trusted, versioned provider/model price registry exists.

Reservations with ambiguous outcomes intentionally remain active. The ledger exposes an owner-scoped inspection API and an internal `reconcile()` operation that requires a non-empty authoritative evidence reference and records the reconciliation source. It does not expose arbitrary client-submitted token settlement through the public API. Automatically expiring an ambiguous paid request could permit overspend. The token reservation is conservative but provider tokenization may differ, so reported usage remains authoritative for settlement. The ledger records observed usage even when it exceeds the reserved estimate; actual usage can therefore reveal that a configured limit was exceeded after the provider has already processed the request.

Tests have been added for provider reservation/settlement/release, owner-scoped pending-reservation inspection, authoritative reconciliation metadata, additive SQLite schema migration, and authenticated budget routes. They have not yet been executed in a verified environment.
