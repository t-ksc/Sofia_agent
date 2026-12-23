# Sofia Agent — Python + Rust migration

## Decision

Python is the primary application/runtime language. Rust is reserved for measured performance-critical components and native integrations. TypeScript remains in place during migration and is removed only after verified parity.

## Repository baseline

The current default branch is a TypeScript/Node.js ESM project. Its package scripts run TypeScript type-check/build and Node-based tests. The README documents Brain/planning, centralized tool policy, browser automation, durable jobs, local state, Telegram/Discord adapters, SDK/API, and security boundaries. A direct whole-repository language replacement without a complete source inventory and executable regression suite would risk losing these behaviors.

## Required workstreams

1. **API and SDK parity** — reproduce routes, request/response schemas, auth, streaming, cancellation, reconnectable runs, and error semantics.
2. **Brain parity** — port state machine/graph execution, planning, verification, repair, traces, budgets, and repository workflows.
3. **Tool gateway and security** — preserve centralized authorization, capability policy, process/container isolation, egress controls, and audit events.
4. **State and jobs** — preserve durable job semantics, checkpoints, resume, idempotency, locking, and persistence guarantees.
5. **Browser and desktop** — preserve Playwright behavior, browser egress proxy, permissions, screenshots, and desktop smoke tests.
6. **Messaging** — preserve Telegram/Discord authorization allowlists, rate limits, deduplication, delivery and reporting.
7. **Skills, memory and integrations** — port storage formats and compatibility; do not imply model-weight self-training where the current system only stores workflow records.
8. **Rust boundary** — introduce Rust only behind a narrow, versioned Python binding after profiling; keep a pure-Python fallback and parity tests.
9. **Operations** — update Docker/Railway build and start commands, health/readiness checks, persistent volumes, secrets, observability, and rollback procedures.

## Acceptance gates

- Full source inventory and dependency/license audit completed.
- Every existing public API and tool has a parity test.
- Existing security and authorization tests have Python equivalents.
- Unit, integration, browser, messaging, and deployment smoke tests pass.
- Python package builds reproducibly; Rust extension builds for the Railway target.
- Staging deployment passes before production cutover.
- Rollback to the existing TypeScript deployment remains available until production verification completes.

## Safety rule

This branch is additive. Do not delete TypeScript source, change production Railway settings, rotate secrets, or switch the production entrypoint until all acceptance gates pass and the owner approves the cutover.
