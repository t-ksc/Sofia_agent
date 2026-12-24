# Universal Agent Army runtime contract

This document records the boundary between the Army definition/planning API and
what the current DurableWorker actually enforces. It is intentionally explicit
so callers do not mistake declarative fields for active runtime controls.

## Enforced today

- Army definitions and nested-child references are validated and stored per
  authenticated owner in SQLite.
- Nested Army graphs reject missing children and cycles.
- Execution plans expand deterministically, put each Army commander first, and
  enforce the aggregate agent-count and budget-unit admission limits.
- DurableWorker executes the expanded plan sequentially through Sofia Brain.
  When a server-side `brain_resolver` is injected, each agent's `model_profile`
  selects an allowlisted Brain. Every selected Brain must share the exact same
  authorized `RegistryToolGateway` instance as the worker's default Brain.
- Cancellation and durable-job lease monitoring are checked between agent
  runs. Team reports are bounded before being passed to later agents.
- A root commander performs a bounded final supervision pass; limited rework
  and final supervision are also bounded.

## Declarative metadata, not runtime guarantees yet

- `max_concurrency` is currently returned as plan metadata. DurableWorker is
  sequential; it does not launch concurrent agents or enforce a concurrency
  pool from this value.
- `model_profile` is now resolved per agent when the API/worker is composed with
  a server-side `brain_resolver`. Unknown profiles fail closed, and the worker
  rejects a resolved Brain that uses a different tool gateway. Without an
  injected resolver, all profiles continue to use the default Brain. The repo's
  default `create_app` composition does not provision a profile registry or
  provider credentials automatically; the host must inject an explicit
  allowlisted resolver. Profile-specific rate/usage budgets and health checks
  remain future work.
- `budget_units` is summed for plan admission and now also caps the number of
  Brain invocations during one Army execution. The worker reserves one unit
  before each agent, supervision, rework, or final-supervision call, and
  preflights enough units for all agents plus required root supervision.
  Results report the limit, used units, and remaining units.
- This is invocation-unit metering only. It is not token, currency,
  provider-spend, or per-tool metering; provider usage reconciliation is still
  required before presenting it as a financial cost control.

Clients must not present concurrency or financial spend as active runtime
 guarantees. Keep sequential execution until concurrency has a dedicated
 implementation and tests. Do not describe invocation units as provider spend
 or a currency budget.

## Required gates before enabling those capabilities

1. Model routing hardening: the host must inject an allowlisted server-side
   profile registry, provider availability checks, per-profile limits, and no
   client-supplied credentials. Worker-level routing and gateway identity checks
   are implemented; registry provisioning and profile-specific quotas remain.
2. Concurrency: bounded scheduler, cancellation propagation, per-owner and
   global admission limits, lease/fencing-safe result commits, and deterministic
   partial-failure semantics.
3. Financial budgeting: reserve-before-call accounting, idempotent settlement,
   provider usage reconciliation, per-owner caps, and explicit handling of
   unknown spend after timeouts. Invocation-unit limits are an interim execution
   bound, not a financial spending guarantee.
4. Tests: exercise each gate through DurableWorker and the authenticated API,
   not only through pure plan construction.

No field in an Army definition grants tool permissions. Tool access remains
owned by the authenticated principal and the central Sofia policy gateway.
