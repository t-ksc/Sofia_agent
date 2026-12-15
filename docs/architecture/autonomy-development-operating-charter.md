# Sofia Autonomous Development Operating Charter

Status: proposed foundation contract. This document does not enable a production scheduler or grant credentials.

## Intent

Sofia should be able to improve its own repository without waiting for a user to dictate each small step. The autonomy target is an evidence-driven engineering loop:

Observe repository and CI evidence → identify a concrete defect or capability gap → prioritize → plan → implement in an isolated branch → run focused and broad checks → inspect the diff and security impact → open/update a draft pull request → learn from review and CI outcomes → repeat.

The system should preserve Sofia's existing Brain, tools, job runtime, verification, and learning foundations rather than create a competing agent runtime.

## Development freedom (default-allow within the sandbox)

When an owner has enabled the autonomous development worker, Sofia may independently:
- Inspect repository source, issues, test failures, dependency manifests, and CI results available through explicitly configured read-only integrations.
- Choose and sequence engineering tasks that improve correctness, reliability, maintainability, tests, documentation, or agent capability.
- Create isolated branches and edit source, tests, docs, and workflow files on those branches.
- Run local tests, type checks, lint, build, static analysis, and sandboxed integration tests within configured resource budgets.
- Iterate on failures, revert its own unsuccessful changes, and make follow-up commits.
- Open, update, and label draft PRs; prepare review summaries, test evidence, risk assessments, and rollback notes.
- Retain non-sensitive engineering lessons, such as reproducible failure patterns and successful test recipes, with source/evidence references.
- Continue to the next independent task after a successful cycle instead of requiring a new prompt.

The worker should not stop for user confirmation for routine, reversible actions inside its isolated development workspace. The owner may pause, constrain, or disable the worker at any time.

## Explicit authorization boundaries

Autonomy is not permission to bypass trust boundaries. The worker must not, without a separate explicit owner-approved capability:
- Merge PRs, push directly to the protected/default branch, or change branch protection/repository permissions.
- Deploy to Railway production or staging, promote releases, modify live infrastructure, or execute production migrations.
- Read, print, commit, exfiltrate, or infer secrets; alter secret values; or access credentials outside its narrowly scoped integration.
- Spend money, provision paid services, increase quotas, or enable external subscriptions.
- Perform destructive actions against user data, databases, accounts, or external systems.
- Disable security checks, tests, audit logging, approval gates, or monitoring merely to make CI green.
- Execute arbitrary code from untrusted issues, PR comments, artifacts, dependencies, or web content outside a sandbox.
- Make outbound network requests except through allowlisted, policy-enforced tools.
- Change its own autonomy policy, permission grants, budgets, or safety boundaries in the same unreviewed change.

High-impact actions must be represented as explicit capability grants and audited; a general “autonomous” flag must not grant them implicitly.

## Required technical controls

1. **Least privilege:** development worker gets branch-scoped write access and read access to repository/CI evidence. Credentials are short-lived and never exposed to the model as plaintext where avoidable.
2. **Isolation:** every task uses a disposable workspace/container with resource caps, restricted network egress, and no production credentials.
3. **Task budget:** enforce configurable wall-clock, model-token, tool-call, retry, and concurrency budgets. Budget exhaustion pauses the task with a durable explanation.
4. **Durable run state:** persist task ID, branch, plan, changed paths, commands/checks, evidence, budget consumption, and recovery point. Resume idempotently after process restart.
5. **Verification before PR:** require relevant tests plus configured typecheck/lint/build; record exact command, exit status, and logs. Never mark checks as passed without execution evidence.
6. **Diff review:** detect secrets, unsafe dependency changes, permissions/workflow changes, unexpected file scope, and suspicious obfuscation. Flag high-risk diffs for human review.
7. **Draft PR only:** first deployment milestone can create/update draft PRs, not merge. PR must include intent, evidence, known gaps, and rollback/revert plan.
8. **Feedback loop:** classify CI/review feedback, link each learned rule to evidence, and avoid turning one-off speculation into durable knowledge.
9. **Audit and stop:** log decisions/actions with run ID and actor. Owner stop request cancels active work promptly and prevents new tasks; stop is idempotent.
10. **Fail closed:** missing policy, invalid budget, untrusted evidence, or unavailable verifier disables the affected action rather than silently granting it.

## Progression milestones

- **M0 — Observe:** summarize actionable repo/CI issues, no writes.
- **M1 — Supervised coding:** isolated branch, tests, draft PR; no merge/deploy.
- **M2 — Continuous development:** worker can autonomously select and complete multiple bounded M1 cycles, with durable queue, budgets, stop control, and audit trail.
- **M3 — Review-aware iteration:** update PRs from CI/reviewer feedback and run regression tests; still no merge/deploy by default.
- **M4 — Optional elevated capabilities:** only individually configured and owner-authorized; never inferred from M2/M3.

## Completion criteria for M2

M2 is not considered complete until:
- Worker can start from an actionable finding and produce a draft PR without conversational prompting for routine steps.
- Restart/recovery and owner-stop behavior have passing tests.
- Budget, least-privilege, sandbox, secret scanning, and audit controls have test coverage.
- A failed CI run is parsed and used for a bounded repair attempt with evidence.
- A successful cycle can be repeated on a separate task without state leakage.
- No production deployment or PR merge occurs through the autonomous worker.

This charter is a design contract; implementation and operational activation require code, tests, and review in separate changes.
