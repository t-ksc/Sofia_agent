# Sofia Universal Agent Army — Rattle + Rust Hybrid

Status: owner-scoped API, persistent Army registry, nested execution planning, and a bounded dependency-aware parallel TypeScript coordinator are implemented on the integration branch. The full Rattle + Rust production runtime is not yet complete or deployed.

## Goals

Let each tenant define arbitrary armies, roles, departments, commanders, specialist agents, nested armies, workflows, model profiles, and capability sets without adding a new hard-coded agent type for each use case. "Unbounded" means extensible schema and hierarchy, not infinite execution: active work is bounded by tenant quotas, provider limits, and available compute.

This is an additive subsystem. It must integrate through the existing Sofia Brain, Tool Gateway, job lifecycle, audit, and authorization contracts. It must not create a second unrestricted execution path.

## Hybrid responsibility split

### Rust — production execution boundary

- Own runtime state transitions, task scheduling, bounded worker pools, cancellation, timeouts, leases, retry policy, and resource accounting.
- Validate tenant/army/agent ownership on every read and mutation.
- Enforce capability grants at execution time through the existing central Tool Gateway.
- Treat unknown tools and capabilities as denied.
- Persist durable state through the existing durable-job abstraction; do not assume process-local memory is production persistence.
- Emit auditable events and evidence references. A task is not successful until the existing independent verification layer accepts its result.

### Rattle — formal specification and proof workstream

- Specify invariants for agent identity, army membership, tenant isolation, hierarchy acyclicity, lifecycle transitions, bounded budgets, and task ownership.
- Develop proof-backed components only when the exact Rattle/AnTT toolchain and target environment can build and check them.
- Keep Rattle out of the production authorization decision until the required contracts are actually checked and the compiler/toolchain threat model is reviewed.
- Do not treat a passing Rust test, a Rattle typecheck, or a partial proof as proof of the whole distributed system.

Rattle is currently a research preview. The upstream project says it is not security audited, is not maintained/accepting contributions, supports x86-64 Linux only, and has an incomplete language/standard library. Therefore the first implementation keeps Rust as the fail-closed production enforcement layer. Rattle is an isolated specification/proof workstream, not a production dependency.

## Domain model

- Tenant owns zero or more armies.
- Army has exactly one tenant, a unique ID, a commander who is a member, zero or more agent members, and zero or more child armies.
- Agent has a tenant, an owning army, a user-defined role/objective, model profile, capabilities, and tool grants.
- Roles and capabilities are data, not enums, so users can invent new specialties.
- A child army must belong to the same tenant as its parent. The army graph must be acyclic.
- Agent IDs and army IDs are globally unique within the registry. Cross-tenant references are rejected.
- An agent can participate in multiple armies only through explicit membership records and policy grants; the initial Rust foundation intentionally models one owning army per agent.

## Runtime contract

1. Authenticate and resolve tenant/owner identity.
2. Load the army and verify ownership.
3. Validate the army graph and membership.
4. Plan tasks through Sofia Brain.
5. Resolve each requested capability to a registered tool.
6. Re-authorize every tool invocation at execution time; planning never grants permission.
7. Enforce concurrency, time, token, output, and monetary budgets independently.
8. Execute through the existing Tool Gateway and sandbox boundary.
9. Persist checkpoints and audit events.
10. Verify outcomes independently; return completed/partial/blocked/failed with evidence.

## Module map

- `rust/sofia_army_runtime`: first deterministic domain-validation crate.
- `rattle/army_contracts`: Rattle source workstream for identity and limit primitives.
- `src/army`: owner-scoped Army definitions, hierarchy/dependency validation, filesystem persistence, nested execution-plan generation, and durable parent-run coordination.
- `src/api/server.ts` and `src/api/entrypoint.ts`: authenticated Army CRUD/run endpoints and startup recovery through the existing Job Runtime.
- `python/sofia_runtime`: parallel research implementation of Army graph planning, allocation, durable worker checkpoints, provider usage and budgets; it is not the Railway TypeScript production entrypoint.
- `rust/sofia_army_runtime`: deterministic domain validation, dependency-aware plan generation, and a thread-safe bounded admission primitive; authoritative production scheduling/execution integration remains unfinished.
- Existing durable jobs, security, tools, and audit modules remain authoritative.

## Current implementation status

- [x] Owner-scoped Army CRUD API with explicit read/write/execute scopes.
- [x] Persistent filesystem Army registry with hashed owner paths, atomic publication, optimistic versions, and soft archive.
- [x] Owner-scoped durable parent runs with immutable snapshots, child Job Runtime IDs, cancellation, and startup recovery.
- [x] Nested child Army expansion into an immutable execution plan.
- [x] Commander-first, stable dependency-aware member ordering.
- [x] Per-member execution through the existing Sofia Job Runtime, Brain, Tool Gateway, approvals, and audit path.
- [x] API and domain regression tests added; PR CI is being enabled for TypeScript, Python, Rust, and CodeQL.
- [x] Bounded dependency-aware parallel scheduling in the TypeScript coordinator, with up to four active child jobs per Army run, durable per-member checkpoints, restart reconciliation, and parent cancellation fan-out.
- [ ] Rust-owned production worker pool, per-agent isolation, and resource scheduling.
- [x] Owner/Army-scoped durable Agent Message Bus and shared-memory API with live membership validation and bounded payload/storage.
- [ ] Delivery leases, per-recipient acknowledgement tracking, and cross-process message recovery.
- [ ] Rust runtime integration as the authoritative scheduler/contract enforcement boundary.
- [ ] Versioned TypeScript/Rust Contract Gateway and fail-closed compatibility checks.
- [ ] Reproducible Rattle toolchain and archived real proof outputs; current Rattle files are not proofs.
- [ ] Shared transactional persistence and worker fencing before multiple Railway replicas.
- [ ] Full load, failure-injection, tenant-isolation, and production acceptance tests.

The TypeScript coordinator runs up to four independent members concurrently within the earliest unfinished Army, while enforcing commander-first execution, same-Army dependency barriers, and nested-Army phase barriers. Completion reports and member checkpoints are committed atomically to avoid duplicate reports after a process interruption. The initial collaboration slice provides durable owner/Army-isolated messages and shared-memory entries with live membership checks; it is not yet a leased delivery queue or a cross-replica message bus. It is bounded to 1,000 expanded members per run and four parent runs per process. This remains single-process filesystem coordination; it is not horizontally scalable and is not yet the authoritative Rust runtime.

## Delivery phases

1. Domain model and tenant/hierarchy validation (this branch).
2. API schemas and persistence migrations, integrated with existing owner-scoped storage.
3. Army builder and template lifecycle.
4. Bounded Rust scheduler integrated with existing durable jobs.
5. Agent messaging and shared memory with tenant/army scopes (initial single-process filesystem/API slice implemented; delivery leases and per-recipient acknowledgements remain).
6. Model/tool routing and marketplace with explicit capability grants.
7. Stress, isolation, recovery, and adversarial tests.
8. Rattle contracts/proofs for selected invariants after the toolchain is reproducibly available.
9. Staging deployment and operational evidence before production.

## Acceptance criteria

- Arbitrary user-defined role names and capability labels are accepted as data.
- Duplicate IDs, missing commanders, dangling child references, cross-tenant links, and hierarchy cycles are rejected.
- Every task and tool action is owner-scoped and re-authorized.
- Concurrency and resource use are bounded.
- Cancellation and retries cannot silently duplicate side effects.
- Tests prove forbidden operations did not occur.
- Existing Sofia API, Brain, Tool Gateway, and messaging paths remain the only execution authority.
- CI reports Rust checks separately from Rattle proof status. Rattle is never labelled proved until the real checker output is archived.

## Non-goals for this first slice

- No claim of infinite agents or unlimited compute.
- No automatic access to every tool or internet destination.
- No self-modification of security policies.
- No production Rattle dependency.
- No direct production Railway change.
