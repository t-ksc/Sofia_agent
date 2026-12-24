# Provider usage accounting

## Current implementation status

The Python runtime now contains `SQLiteProviderUsageLedger` in
`sofia_runtime.usage`. It is a persistence primitive, not an active metering
feature. It is not yet connected to the provider HTTP response, Brain run
context, worker agent identity, or API reporting routes. Do not display its
contents as live usage until that integration is complete.

## Ledger contract

- A record is created only from trusted server-side provider response metadata
  and authenticated runtime context. Never accept token counts or prices from
  a client request.
- The idempotency key is unique within a principal, so retries or repeated
  delivery of the same provider observation do not double-count it.
- All reads are scoped by both authenticated principal and run ID.
- Token values must be non-negative integers. A total may be derived only when
  both input and output counts are present.
- Cost is optional and must be a finite non-negative decimal paired with a
  three-letter currency code. Costs in different currencies are never summed.
- Missing provider price is represented as unpriced, not zero. A summary marks
  cost incomplete whenever any recorded request has no reported price.
- The ledger stores no prompt or completion text and does not store provider
  credentials.

## Required integration before enabling reports or financial caps

1. Extend the OpenAI-compatible transport to preserve normalized usage,
   provider request ID, model, and any provider-reported cost metadata. Do not
   infer usage from text length. Providers that omit usage must be explicitly
   marked unknown.
2. Carry trusted principal, run, army, and agent identity through a scoped
   execution context. Planner and verifier calls must both be attributed.
3. Record observations idempotently after successful provider responses.
   A timeout after a provider accepted a request has an unknown outcome unless
   the provider can reconcile it by request ID; it must not be reported as zero.
4. Expose owner-scoped summaries through authenticated API routes, with
   per-agent, per-army, provider, and model dimensions. Do not leak aggregates
   across principals.
5. Add reserve-before-call and settle/reconcile logic before claiming that a
   currency budget is enforced. A provider that cannot return authoritative
   cost data must trigger the configured unknown-cost policy, not silently
   pass a spend cap.
6. Test retries, duplicate delivery, timeouts, provider-specific usage shapes,
   absent usage, absent prices, currency separation, and cross-tenant access.

Until these gates are implemented and tested, `budget_units` remains an
execution-plan admission ceiling only. The ledger does not itself block model
calls or enforce financial budgets.
