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


## Repository intelligence

The authenticated `POST /v1/development/scan` endpoint performs a bounded, read-only
inventory of the configured `SOFIA_TOOL_ROOT`. It reports language/file counts and
TODO/FIXME/HACK markers with file and line references. It skips dependency/build
directories, symlinks, environment files, sensitive directories (such as `credentials`
and `secrets`), and filenames indicating credentials or secrets. File count, per-file size, total bytes, and finding count are capped.

The scanner does not execute repository code, modify files, create commits, or open
pull requests. Its output is an input for a future planner; proposed changes still
flow through the owner approval ledger.


## Scan-to-proposal loop

`POST /v1/development/scan/proposals` runs the same bounded scan and turns each TODO,
FIXME, or HACK marker into an owner-scoped proposal. A deterministic SHA-256
idempotency key prevents duplicate proposals when the same marker is scanned again.
The endpoint caps each request at 50 proposals (25 by default), marks HACK findings as
high risk and TODO/FIXME findings as medium risk, and reports when results were
truncated. Each generated proposal remains in `proposed` state and requires explicit
owner approval. The response explicitly confirms that execution has not started.
This is an initial deterministic triage loop, not an LLM code reviewer or an automatic
code modifier.


## Repository inventory signals

The bounded scanner also reports language counts, common project manifests, source-file counts,
and conventional test-file counts. Marker summaries redact common API-key, token, secret,
password, and authorization assignments. Sensitive directories and files remain excluded.

The scan-to-proposal endpoint adds a medium-risk, owner-approved review proposal when source
files are present but no conventional test files are detected. This is explicitly a heuristic:
projects may use nonstandard test discovery, so the proposal asks for verification rather than
asserting that tests do not exist. The scan response includes the inventory signals to support
future planner prioritization. Analysis remains read-only and does not start execution.


## Optional development worker

`python/sofia_runtime/development_worker.py` adds an adapter-driven worker loop. It can claim
only queued tasks (which are owner-approved by default), renews its lease while a handler is
running, rejects completion from an expired lease, records handler failures, and passes a
cooperative cancellation event to the handler. Error summaries redact common secret
assignments.

The FastAPI app accepts an explicitly injected `development_worker` and starts/stops it with
the application lifespan. The API and worker must share the exact same ledger instance. No
worker is created by default. The worker does not contain shell, filesystem-write, Git, merge,
or deploy capabilities; those require a separately reviewed handler adapter and sandbox.
