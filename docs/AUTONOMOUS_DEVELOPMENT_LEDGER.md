# Sofia Autonomous Development Ledger

The Python runtime now has a durable proposal and execution ledger at
`python/sofia_runtime/development.py`.

## Lifecycle

`proposed -> queued -> running -> completed|failed`

A proposal is approval-gated by default. Only the authenticated owner can approve
or reject their own proposal. Workers can claim only queued tasks and must hold
the current worker lease to finish or fail a task. Expired leases return to the
queue so a crashed worker does not strand work.

## Safety and reliability properties

- Owner-scoped records and owner-scoped listing.
- Idempotency keys prevent duplicate proposals from repeated scans.
- Risk labels support prioritization; high-risk work is never silently approved.
- Explicit approval is required by default before a worker can claim a proposal.
- Worker leases prevent unrelated workers from completing each other's tasks.
- Result payloads and failure summaries are persisted for later review.
- This ledger does not execute shell commands, modify Git refs, merge PRs, or deploy.
  Those capabilities must be connected through separately audited adapters and
  must preserve approval requirements for consequential changes.

## Storage and deployment

SQLite is intended for a single Railway service instance with the database on a
persistent volume. Multi-replica deployments must use a shared transactional
database before enabling multiple workers.

## Next integration steps

1. Compose the store into the FastAPI application lifespan.
2. Add authenticated owner-only proposal, approval, and status endpoints.
3. Connect repository signal discovery to proposal creation.
4. Connect a bounded worker to approved tasks only.
5. Add end-to-end tests against the actual repository adapter and isolated runner.


## Authenticated API integration

The FastAPI runtime exposes the owner-scoped ledger through the existing bearer-token
authentication boundary:

- `POST /v1/development/proposals` creates a proposal. The owner is derived from the
  authenticated principal; request bodies cannot set an owner or disable approval.
- `GET /v1/development/tasks` lists only the authenticated owner's tasks.
- `POST /v1/development/tasks/{task_id}/approve` moves a proposed task to the queue.
- `POST /v1/development/tasks/{task_id}/reject` rejects a proposal.

The API lazily creates `development.sqlite3` beneath `SOFIA_STATE_DIR` (the runtime's
configured `state_dir`) or accepts an injected store for tests. Unknown or foreign-owned
tasks return 404; invalid state transitions return 409. The API does not expose task
claiming or arbitrary command execution. A separately reviewed, bounded execution
adapter is required before autonomous repository mutation can be enabled.

Run focused verification in a Python 3.12 development environment:

```bash
pip install -e '.[dev]'
pytest python/tests/test_development.py python/tests/test_development_api.py
ruff check python/sofia_runtime/development.py python/sofia_runtime/app.py python/tests/test_development.py python/tests/test_development_api.py
```


## Repository analysis to proposal flow

`POST /v1/development/analyze` runs the bounded, read-only repository scanner and
converts discovered TODO/FIXME/HACK markers into deterministic development proposals.
Each proposal is scoped to the authenticated principal, uses a stable fingerprint for
idempotency, and remains in `proposed` status until the owner approves it. HACK markers
are classified as high risk; TODO/FIXME markers are medium risk. The endpoint caps
proposal creation per request (1–50), reports truncation, and explicitly returns
`execution_started: false`.

This is a deterministic first planner, not an LLM deciding to rewrite code. It does not
infer arbitrary repairs, execute tests, write repository files, or open pull requests.
The next stage is a bounded planning interface that can attach a proposed patch plan
and validation requirements to each task, followed by a sandboxed worker that can only
operate on an isolated branch and must report test evidence.


## Repository intelligence and proposal planning

The read-only repository scanner inventories bounded source files, language counts,
conventional test-file presence, and common project manifests. It records TODO/FIXME/HACK
markers as review candidates, redacts common secret assignments from marker summaries,
skips secret-named files and generated/vendor directories, and never follows symlinks or
executes source code.

The `POST /v1/development/scan` endpoint returns the bounded inventory. The
`POST /v1/development/analyze` endpoint turns marker findings into idempotent, owner-scoped
proposals and adds a heuristic proposal when source files exist but no conventional test
files are detected. That signal is only a prompt for review; repositories may use
nonstandard test conventions. The response includes inventory signals so a later planner
can prioritize work using actual repository shape.

All proposals remain in `proposed` until the authenticated owner approves them. Analysis
does not start execution or modify repository files.


## Repository planning layer

Repository inventory and task planning are separate components:

- `RepositoryScanner` performs bounded, read-only inventory and marker detection.
- `RepositoryDevelopmentPlanner` converts inventory signals into deterministic, bounded
  work proposals with stable idempotency keys and risk labels.
- The API persists those proposals in the owner-scoped development ledger, with approval
  required. The planner does not call a model, execute code, or modify repository files.

This separation allows a future reasoning model to enrich candidate plans without gaining
execution authority or bypassing owner approval.


## Fail-closed development worker orchestration

`python/sofia_runtime/development_worker.py` adds a narrow orchestration layer for
already-approved ledger tasks. It claims only `queued` tasks, delegates execution through
an injected `DevelopmentExecutor` protocol, applies an execution timeout, bounds serialized
result size, and records completion or failure only while it still owns the lease.

Important boundaries:

- With no executor configured, `run_once()` returns `disabled` without claiming a task.
- The worker itself has no shell, filesystem, Git, browser, network, or model access.
- Task descriptions are untrusted input. An adapter must treat them as data and enforce
  its own explicit tool allowlist, isolated worktree, sandbox, and audit policy.
- The execution timeout must be shorter than the task lease. A stale worker cannot
  overwrite a result after losing its lease.
- Cancellation leaves the lease to expire rather than marking uncertain work complete.
- This is orchestration only: no adapter is wired into the production app, no repository
  mutation is enabled, and no automatic commit, PR merge, or deployment is performed.

Focused tests are in `python/tests/test_development_worker.py`; they cover the disabled
default, approval gating, success/failure transitions, timeout, result-size limits, and
lease configuration validation.


## Isolated validation adapter

`python/sofia_runtime/development_executor.py` adds an opt-in
`SandboxedValidationExecutor` that implements the worker's executor protocol using the
existing `BubblewrapProcessRunner`.

- It copies a bounded source snapshot into a temporary workspace; it never mounts or
  modifies the original repository or its Git metadata.
- It skips symlinks, VCS/virtual-environment/build caches, environment files, common
  credential files, key material, and credential directories.
- It runs only operator-configured argv commands from a small executable allowlist.
  Task titles and descriptions are never interpolated into commands or paths.
- Commands run with Bubblewrap's isolated namespaces and network disabled. Output,
  memory, process, file-size, CPU, wall-clock, file-count, and snapshot-size limits are
  enforced by the sandbox and adapter configuration.
- Validation stops after the first failing command and returns bounded execution
  evidence. The temporary workspace is removed when execution ends.

This adapter is validation-only. It does not generate or apply code patches, create
branches, push commits, or open pull requests. It is not wired into the production
worker automatically: an operator must explicitly construct and inject it after
reviewing the source root, configured validation commands, and sandbox host setup.
A dedicated isolated patch-application and Git-PR adapter remains a separate phase.


## Structured patch proposal policy

`python/sofia_runtime/development_patches.py` validates bounded, structured file-edit
artifacts before any future patch application:

- Supports explicit `create`, `update`, and `delete` operations; update/delete require
  an expected SHA-256 of the existing file to prevent stale overwrites.
- Rejects absolute paths, traversal components, platform-ambiguous separators, VCS and
  credential directories, secret/key files, protected CI workflows, and core project
  configuration/lock files.
- Enforces per-proposal file-count, per-file byte, and total-content byte limits.
- Computes SHA-256 for proposed new content and rejects duplicate paths and binary/NUL
  content.
- Returns a normalized artifact marked `validated: true` and `applied: false`.

This is deliberately a validation-only policy layer. It does not read current repository
files, verify the expected hashes against a checkout, follow or resolve symlinks on disk,
write patches, or execute commands. A separate isolated applier must perform those
filesystem checks again immediately before applying edits in a disposable copy, then run
the validation adapter and produce a reviewable diff. No direct source-checkout writes,
Git pushes, merges, or deployments are enabled by this module.

Focused tests: `python/tests/test_development_patches.py`.


## Disposable isolated patch application

`python/sofia_runtime/development_patch_applier.py` adds an opt-in `IsolatedPatchApplier`:

- Revalidates the structured patch artifact before creating a disposable snapshot.
- Copies a bounded source tree while omitting VCS metadata, caches, secret directories/files, key material, and symlinks; source file-count and byte limits are enforced.
- Applies create/update/delete edits only in a temporary workspace. Update/delete operations verify the expected SHA-256 against the copied file immediately before writing.
- Rejects existing create targets, missing/non-regular update/delete targets, symlink traversal, stale hashes, and workspace parents nested inside the source tree.
- Produces a bounded unified diff and SHA-256 report. The source checkout remains untouched; the caller must pass the returned temporary workspace to the sandbox validation executor and clean it up with `cleanup()`.

This adapter is not wired into the production worker or API. It does not commit, push, open PRs, merge, or deploy. A caller must still require owner authorization for patch application and validation, persist an audit record, run the isolated validation adapter, and present the diff and test evidence for review. Temporary workspace cleanup is the caller's responsibility.

Focused tests: `python/tests/test_development_patch_applier.py`.


## Owner-approved isolated patch application

`python/sofia_runtime/development_patch_applier.py` provides the disposable-copy patch
stage. Its lower-level `apply()` method checks file SHA-256 preconditions, rejects
symlink targets, copies a bounded source snapshot without VCS metadata or credentials,
applies create/update/delete edits only in a temporary directory, and returns a bounded
unified diff. The caller must explicitly clean up that workspace.

The higher-level `apply_approved()` flow additionally requires an approval verifier
and a validation callback. The verifier must consult the authoritative owner-scoped
approval ledger for the exact owner, task, and approving principal; the callback must
run the existing sandbox validation against the patched temporary workspace. It removes
the temporary workspace in a `finally` block and returns the diff, validation evidence,
and a pass/fail result without persisting files or creating Git refs.

This is an integration seam, not an enabled production capability: the approval verifier
and sandbox callback must be supplied by trusted application wiring. It does not push
commits, create PRs, merge, deploy, or modify the source checkout. A successful isolated
validation is not permission to promote a patch; a separate review and owner-approved
Git adapter remains necessary.


## Ledger-to-patch validation integration

The patch applier now exposes `apply_from_ledger()`. It verifies the exact task against
`DevelopmentTaskStore.verify_patch_approval()`, requiring the task to remain queued or
running, to have a recorded approval timestamp, and to have been approved by the owner
principal. It then applies the structured artifact in a disposable copy and calls
`SandboxedValidationExecutor.validate_workspace()` to run only operator-configured
Bubblewrap commands with networking disabled. The temporary copy is removed after the
validation callback returns or raises.

The ledger approval check is owner-scoped and is not a caller-provided boolean. The
validation executor now supports an existing patched workspace so it does not silently
validate a fresh copy of the unmodified source tree. This integration remains an explicit
library call; it is not wired into the production worker or API automatically. A passing
result still only produces a report and diff; it does not persist changes, create commits,
push branches, open PRs, merge, or deploy.

Focused tests cover approval state, owner mismatch, successful patched-workspace
validation, and rejection before validation when approval is absent.


Patch approval is additionally bound to the canonical SHA-256 digest of the normalized
patch artifact. Call `PatchProposalValidator.digest(artifact)` and persist it with
`DevelopmentTaskStore.bind_patch_proposal()` while the task is still proposed, before
the owner approves the task. The digest binding is immutable. During execution,
`apply_from_ledger()` recomputes the digest and the ledger verifies that the exact
approved artifact is being applied; a modified artifact or a task without a bound patch
proposal is rejected before a workspace is created.


The authenticated API exposes this binding step at
`POST /v1/development/tasks/{task_id}/patch-proposal`. The owner receives the normalized
artifact and its digest for review; the endpoint does not apply it. The task must still
be in `proposed` state, and only the authenticated owner can bind the immutable digest.
The owner then uses the existing approve endpoint as a separate action.
