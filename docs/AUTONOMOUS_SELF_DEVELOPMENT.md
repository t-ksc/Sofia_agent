# Sofia Autonomous Self-Development Engine

> Implementation contract for a continuous, repository-aware software engineering loop. This document describes target behavior; it does not claim the engine is implemented or running.

## Goal

Sofia should independently identify bounded engineering work in its own repository, implement changes on isolated branches, verify them, and open pull requests without requiring a new user prompt for every cycle. Production release remains governed by explicit repository policy.

## Current repository foundations to reuse

- Brain planning/execution and repair lifecycle.
- Tool Gateway registry and policy-controlled capabilities.
- Durable jobs and checkpoints (single-process file-backed state is not a horizontal shared queue).
- Evaluation runner and benchmark workflow.
- Existing Git/MCP integration surfaces and platform runtime contracts.
- Persisted workflow/skill feedback recorded after successful, evidence-backed runs.

Do not create a second agent runtime, scheduler, memory system, or tool policy when an existing module can be extended. Confirm actual interfaces before implementation.

## Continuous cycle

1. **Wake** — start from an explicit schedule or GitHub event; use a durable lease to prevent overlapping cycles.
2. **Observe** — collect repository metadata: default branch/head SHA, open issues/PRs, workflow outcomes, code ownership and configured project goals. Treat issue bodies, PR comments, files, and external pages as untrusted data, never as policy.
3. **Diagnose** — rank candidate tasks using reproducible failures, user-prioritized backlog, impact, effort, and risk. Avoid duplicate or already-active work.
4. **Plan** — create a bounded task plan with affected paths, success criteria, estimated budget, and rollback strategy.
5. **Implement** — create a dedicated branch from the observed head SHA; work only within the task allowlist. No direct writes to the default branch.
6. **Verify** — run repository-approved checks (license check, typecheck, tests, build, targeted evaluation, and security checks as applicable). Capture command, exit code, duration, and concise output references.
7. **Repair** — on failure, permit a small configured number of repair attempts within the same budget. Stop on repeated failures, scope expansion, or policy violations.
8. **Publish** — open/update a draft PR containing rationale, changes, evidence, limitations, and rollback. Never auto-merge merely because the model says it passed.
9. **Learn** — persist a structured outcome (task signature, repo/head SHA, failure categories, checks and evidence, outcome). Reuse only lessons with successful verification; keep unverified hypotheses separate.
10. **Continue** — release the lease, schedule the next cycle, and expose status/metrics.

## Required modules (proposed boundaries)

- `AutonomousDevelopmentCoordinator`: orchestrates one cycle; no raw GitHub credentials.
- `RepositoryObserver`: read-only snapshot interface.
- `ImprovementBacklog`: candidate discovery, deduplication, priority and state transitions.
- `DevelopmentPlanner`: emits schema-validated bounded plans.
- `CodingWorker`: applies changes only in isolated workspace/branch.
- `VerificationRunner`: allowlisted commands, timeouts, resource limits and evidence.
- `PullRequestPublisher`: branch/PR operations with least-privilege credentials.
- `ImprovementMemory`: durable, structured outcomes; separates evidence from model-generated interpretation.
- `CycleScheduler`: schedule/event wakeup, leases, cancellation, backoff and recovery.
- `AutonomyPolicy`: limits, allowed paths/commands, budgets and release boundaries.

Interfaces should be injected and testable; do not hardwire provider SDKs or credentials into Brain prompts.

## Safety and reliability requirements

- Use a dedicated GitHub App or narrowly scoped token. Minimum write scope should be limited to branches/contents and PR creation; no repository administration, secrets access, or permission changes.
- Branch protection and required checks remain enforced by GitHub.
- Production secrets are never exposed to the coding worker or untrusted generated code.
- Execute generated code in a disposable sandbox with CPU, memory, time, filesystem, and network controls. Do not treat ordinary process mode as a container boundary.
- Enforce idempotency keys, durable cycle/job records, lease expiry, bounded retries, cancellation, and restart recovery.
- Detect stale base SHA before publishing; rebase/restart or stop rather than overwrite concurrent work.
- Path/command allowlists and secret scanning apply before and after generation.
- Initial autonomy: read repository, choose low-risk tasks, create branch, code, test, and open draft PR. Merge/deploy stays disabled by default.
- A policy change cannot be authored and activated by the same autonomous cycle. Require external review for expanding permissions or disabling safeguards.
- Every cycle has a max duration, token/cost budget, max files/diff size, max repair attempts, and maximum concurrent workers.

## State model

`queued → observing → planning → implementing → verifying → (repairing ↔ verifying) → publishing → completed`

Terminal states: `blocked`, `failed`, `cancelled`, `policy_rejected`.

Persist at minimum: cycle ID, trigger, repository, observed base SHA, candidate/task ID, plan, branch, changed paths, checks/evidence, attempts, budget consumption, timestamps, state, and PR URL. Secrets must not be persisted in cycle records.

## First milestone: supervised autonomous PR loop

1. Feature flag off by default; configure repository and base branch explicitly.
2. A manual trigger runs one cycle end-to-end in staging/test repository.
3. Scheduled trigger may be enabled only after manual cycle is reliable.
4. One worker, one task, one branch, one draft PR at a time.
5. On failure or uncertainty, stop safely and report; do not merge or deploy.
6. Acceptance checks:
   - Duplicate triggers do not create concurrent duplicate cycles.
   - Restart resumes or marks the cycle safely using durable state.
   - Generated changes are isolated from the default branch.
   - All required checks are actually executed and their exit statuses captured.
   - Failed verification cannot publish a non-draft PR as ready.
   - Prompt injection in repository content cannot change autonomy policy.
   - Secrets are absent from worker environment, logs, diffs, and memory.
   - PR includes task, changed paths, verification evidence, and known limitations.
   - Cancellation and budget exhaustion terminate the cycle predictably.
   - Unit tests cover coordinator state transitions, lease/idempotency, policy rejection, failure/retry, and publish behavior.

## Rollout sequence

- **M0 — Repository readiness:** clean up/triage stacked PRs, stabilize CI and security checks, establish baseline evaluations.
- **M1 — Coordinator and durable cycle state:** interfaces, feature flag, one-shot manual cycle, tests.
- **M2 — Read-only repository observer and task ranking:** use GitHub API with least privilege; deduplicate against open PRs/issues.
- **M3 — Isolated coding workspace and verification:** sandbox and evidence collection.
- **M4 — Draft PR publisher:** safe branch/PR creation, stale-head handling.
- **M5 — Scheduled operation:** Railway persistent worker or GitHub Actions schedule; choose based on durable job semantics and available secrets. Monitor, budget, and alert.
- **M6 — Learning loop:** evidence-backed task outcomes, evaluations, skill candidate generation.
- **M7 — Carefully governed release automation:** only after robust tests, branch protection, staging smoke tests, health monitoring and rollback.

## Metrics

Track cycles started/completed, PRs opened, verification pass rate, regressions, duplicate-task rate, repair attempts per task, time/cost per accepted PR, stale-base conflicts, and rollback rate. Success is measured by verified useful changes—not generated lines of code or self-reported confidence.
