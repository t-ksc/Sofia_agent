# Provider usage accounting

## Implemented in the Python runtime

The OpenAI-compatible provider now extracts reported token usage from successful
chat-completion responses and forwards it to the owner-scoped SQLite ledger.
It recognizes the standard `prompt_tokens` / `completion_tokens` /
`total_tokens` fields and common `input_tokens` / `output_tokens` aliases.
It records cost only when both an amount and explicit currency are supplied.
Missing usage or price remains unknown; no values are inferred from text length.

Sofia Brain establishes a request-scoped attribution context containing the
authenticated principal, run ID, and optional Army agent ID. Planner and
verifier requests inherit that context. The Army worker passes the actual agent
ID for each specialist and the commander review. The authenticated API exposes
`GET /v1/runs/{run_id}/usage` for an individual Brain run and
`GET /v1/jobs/{job_id}/usage` for an Army job. The job-level summary aggregates
all run IDs under that job, with separate agent, provider/model, and
agent/provider/model breakdowns. Both routes first enforce authenticated
owner scope; the job route also verifies job ownership before reading usage.

The ledger deduplicates by principal and provider idempotency key, validates
non-negative integer token counts, stores optional finite decimal costs, and
keeps different currencies separate. It stores no prompts, completions, or
credentials.

## Important limitations

- Only the configured OpenAI-compatible response usage fields are normalized.
  Provider-specific extensions need explicit adapters and contract tests.
- Provider request IDs are used as idempotency keys when available. If a
  provider omits a request ID, a generated unique key is used; repeated
  delivery cannot be deduplicated reliably in that case.
- If the provider omits usage, the request is recorded with unknown token
  counts. If it omits an explicit cost currency, cost remains unknown.
- Usage persistence is best-effort after a successful paid model response.
  A storage failure is logged and does not turn the already successful provider
  response into a retry. Therefore reporting can have gaps and is not a
  financial-grade reconciliation ledger.
- The runtime does not yet reserve spend before provider calls, reconcile
  ambiguous timeouts with provider request IDs, or enforce financial budgets.
  `budget_units` remains an execution-plan admission ceiling, not a currency
  or token spend cap.
- A run's usage endpoint reports only calls made inside a Brain run with an
  authenticated principal. Calls made outside that context are not attributed.

## Required next steps before financial budget enforcement

1. Add provider-specific response adapters and fixture-based tests for actual
   supported providers, including cached/reasoning token fields where relevant.
2. Persist ambiguous request outcomes and reconcile them against provider
   request IDs or billing exports.
3. Add transactional budget reservations before calls, then settle actual
   provider usage and handle unknown-cost policies explicitly.
4. Add owner-scoped army-level aggregation across child runs and per-provider
   / per-model breakdowns, without combining unlike currencies.
5. Add operational alerts for missing usage, failed ledger writes, and
   reconciliation differences.
