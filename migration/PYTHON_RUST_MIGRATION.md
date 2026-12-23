# Sofia Agent — Python + Rust migration

## Decision

Python is the primary application/runtime language. Rust is reserved for measured performance-critical components and native integrations. TypeScript remains in place during migration and is removed only after verified parity.

## Implemented in migration branch

- Python policy/effect classification with conservative defaults and production configuration checks.
- Python Tool Registry, historical `browser.navigate` alias, JSON-schema-subset validation, centralized gateway, approval hook, evidence IDs, and audit interface.
- Bounded Brain plan executor with ordered dependencies, run state events, cancellation, timeouts, and step/tool limits.
- Rust core crate with effect classification, SHA-256 primitive, and unit tests.
- Python tests for policy, tool gateway, Brain plan execution, workspace containment, durable jobs, messaging allowlists, and user memory.
- SQLite-backed durable jobs with transactional worker leases and owner-scoped cancellation.
- Workspace file operations with secret-path blocking and an explicit requirement for an injected isolated process sandbox.
- User-scoped memory with hashed owner identities, bounded storage, secret redaction, injection filtering, and Thai/English explicit-memory parsing.
- Fail-closed messaging access policy requiring both allowed user and conversation IDs.

These are foundational vertical slices, not a complete migration. No production endpoint has been switched.

## Required workstreams

1. **API and SDK parity** — routes, request/response schemas, auth, streaming, cancellation, reconnectable runs, and error semantics.
2. **Brain parity** — port the full graph execution, model routing, planning, verification, repair/replanning, traces, budgets, and repository workflows.
3. **Tool gateway and security** — preserve centralized authorization, capability policy, process/container isolation, browser egress controls, approvals, and durable audit events.
4. **State and jobs** — durable job semantics, checkpoints, resume, idempotency, leases, locking, and persistence guarantees.
5. **Browser and desktop** — Playwright behavior, browser egress proxy, profiles, permissions, screenshots, native desktop driver, and smoke tests.
6. **Messaging** — Telegram/Discord transports, owner and channel allowlists, rate limits, deduplication, delivery and private development reports.
7. **Skills, memory and integrations** — port storage formats, retrieval, compatibility, and integrations.
8. **Rust boundary** — keep the native crate narrow; introduce a versioned Python binding only after profiling and parity tests; maintain a pure-Python fallback.
9. **Operations** — Docker/Railway build and start commands, health/readiness checks, persistent volumes, secrets, observability, and rollback.

## Acceptance gates

- Full source inventory and dependency/license audit completed.
- Every existing public API and tool has a parity test.
- Existing security and authorization tests have Python equivalents.
- Unit, integration, browser, messaging, and deployment smoke tests pass.
- Python package builds reproducibly; Rust core builds for the Railway target.
- Staging deployment passes before production cutover.
- Rollback to the existing TypeScript deployment remains available until production verification completes.

## Safety rule

This branch is additive. Do not delete TypeScript source, change production Railway settings, rotate secrets, or switch the production entrypoint until all acceptance gates pass and the owner approves the cutover.
