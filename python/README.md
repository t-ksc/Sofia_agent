# Python + Rust migration target

Python is Sofia's primary application and runtime language. Rust is used for deterministic, performance-sensitive native core components. Migration remains additive until behavior parity and deployment gates pass; TypeScript is retained only as a temporary compatibility reference.

## Implemented foundation

- Typed environment policy and conservative tool-effect classification.
- Tool registry, including the historical `browser.navigate` compatibility alias.
- JSON-schema-subset input validation and one centralized asynchronous Tool Gateway.
- Approval gates for writes, shell, and destructive effects; immutable input snapshots, evidence IDs, and audit sink interface.
- Bounded Brain execution with dependency-ordered plans, cancellation, timeouts, state events, and execution limits.
- Rust core crate with mirrored effect classification and SHA-256 helper; Python fallback remains available.
- FastAPI liveness/readiness, authenticated synchronous runs, and durable owner-scoped job API backed by SQLite.
- Owner-scoped run checkpoints persisted with Brain state events; checkpoints are diagnostic and never resume side effects automatically.
- Optional in-process DurableWorker, enabled explicitly with `SOFIA_WORKER_ENABLED=true`.
- Opt-in desktop host tools with local-principal authority.
- Versioned skill registry and verified-only skill dispatcher.
- Browser adapter with URL policy, bounded page operations, cleanup, and Playwright launch gated on an explicitly verified SSRF-resistant egress proxy.

## API configuration

Set `SOFIA_API_BEARER_TOKEN` to a long random secret and optionally set `SOFIA_API_PRINCIPAL_ID`. Configure the model with `SOFIA_MODEL_BASE_URL`, `SOFIA_MODEL_API_KEY`, and `SOFIA_MODEL_NAME`. Set `SOFIA_TOOL_ROOT` to an existing project directory to compose local file/process tools behind the centralized policy gateway.

The default policy blocks shell and network operations. File writes are gated by the persistent, owner-scoped Python approval inbox: list with `GET /v1/approvals`, then decide with `POST /v1/approvals/{id}` and body `{"decision":"approve","actionHash":"<hash from the pending item>"}` (or `deny`). The action hash is mandatory; approvals expire, are bound to the exact tool input, and can be consumed once. The inbox exposes a redacted argument preview. The old `/v1/tool-approvals` paths remain hidden compatibility aliases.

Linux terminal execution requires `SOFIA_SANDBOX_ENABLED=true`, an existing `SOFIA_TOOL_ROOT`, Bubblewrap (`bwrap`), util-linux `prlimit`, and a non-root service account. Set `SOFIA_ALLOW_SHELL=true` only when the isolated runner is available. The runner creates fresh mount/user/PID/network namespaces, exposes only the project root as writable, masks secret and metadata paths, clears inherited environment variables, and applies resource limits. Network is disabled for `terminal.run`. Missing isolation dependencies fail startup rather than falling back to host execution. This is single-host Linux isolation, not a VM or hostile multi-tenant boundary.

Set `SOFIA_AUDIT_SECRET` to at least 32 random bytes to enable the SQLite HMAC audit chain at `SOFIA_STATE_DIR/security-audit.sqlite3`. HMAC detects tampering but does not encrypt event data. Keep the database access-restricted and store the key separately. Production project-tool composition fails closed without an audit sink.

Check `GET /ready` before sending tasks; `GET /health` is liveness only. Inspect run history at `GET /v1/runs/{run_id}/events` and the latest durable checkpoint at `GET /v1/runs/{run_id}/checkpoint`. A checkpoint reports `resumable: false`. Store initialization does not infer process death or mutate active checkpoints; durable job leases detect expired workers, and uncertain side effects require explicit reconciliation. Sofia never replays potentially side-effecting tools automatically.

## Durable queue

The job API persists and manages jobs. To execute queued jobs in-process, enable the worker explicitly, configure a model, and compose a policy-controlled Tool Gateway. Tune `SOFIA_WORKER_POLL_INTERVAL` and `SOFIA_WORKER_LEASE_SECONDS`. Expired worker leases are marked failed with uncertain outcome and are never replayed automatically. Use one API/worker process with SQLite on persistent storage; do not scale this SQLite queue across hosts.

## Remaining migration and production work

- Complete API/SDK route and streaming parity.
- Complete Brain graph orchestration, replanning, verifier, recovery, and safe resumability; current checkpoints are diagnostic only and require explicit reconciliation before any replay.
- Production-managed browser egress proxy and Playwright deployment verification.
- OS-specific desktop drivers and local pairing.
- Telegram/Discord transports, owner-private delivery, deduplication, and rate limiting.
- Encrypted audit payload storage (current HMAC chain provides integrity only).
- Full skills catalog/handler compatibility.
- Railway image smoke tests, staging deployment, and operational verification.

## Run locally

```bash
python -m venv .venv
. .venv/bin/activate
python -m pip install -e '.[dev]'
pytest
uvicorn sofia_runtime.app:app --app-dir python --reload
```

Rust core:

```bash
cargo test --manifest-path rust/sofia_core/Cargo.toml
```

Do not remove TypeScript compatibility code or switch Railway production until Python/Rust behavior parity is demonstrated by tests and staging smoke tests.

Tool execution history also records redacted `tool.call` lifecycle events (`prepared`, `started`, `succeeded`, `failed`, or `unknown`) with a SHA-256 action fingerprint and deterministic per-run idempotency key. Raw tool inputs are not copied into these lifecycle records. These events improve crash diagnosis; they do not make a run resumable or prove an external side effect did or did not happen.
