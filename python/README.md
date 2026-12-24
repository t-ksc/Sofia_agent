# Python + Rust migration target

Python is the primary application/runtime target. Rust is a separate native core crate for deterministic, performance-sensitive primitives. The migration remains additive until parity gates pass.

## Implemented on this branch

- Typed environment policy matching Sofia's existing effect categories and conservative defaults.
- Tool registry with the `browser.navigate` compatibility alias.
- JSON-schema-subset input validation and one centralized asynchronous Tool Gateway.
- Tool permission enforcement, approval gate for writes/shell/destructive effects, immutable input snapshot, evidence IDs, and audit sink interface.
- Bounded Brain execution with dependency-ordered plans, cancellation, timeouts, state events, and execution limits.
- Rust core crate with mirrored effect classification, SHA-256 helper, and unit tests; Python fallback remains available.
- FastAPI liveness/readiness plus authenticated synchronous runs and a durable owner-scoped job API (`POST/GET /v1/jobs`, `GET/DELETE /v1/jobs/{id}`); SQLite queue persistence is initialized lazily under `SOFIA_STATE_DIR`.
- Optional in-process DurableWorker lifecycle: set `SOFIA_WORKER_ENABLED=true` and explicitly compose a Brain plus policy-controlled Tool Gateway; the API creates the shared SQLite queue and starts/stops the worker with application lifespan. Alternatively inject a worker built with the same `SQLiteJobStore`. The default remains disabled and never creates a partially configured worker.
- Opt-in desktop host tools for screen capture, allowlisted app launch, and approved input control; authority is bound to a local host principal.
- Versioned skill package registry and verified-only skill dispatcher with trusted approval checks, bounded execution, cancellation, and trace events.
- Browser tool adapter with navigation, DOM observation, selector/coordinate clicks, form entry, select, scroll, keyboard, history, screenshots, per-run cleanup, and vision-guided replanning. The API now composes Playwright automatically when browser deployment settings are present.

## API configuration

Set `SOFIA_API_BEARER_TOKEN` to a long random secret and optionally set `SOFIA_API_PRINCIPAL_ID` to the authenticated principal identity. Configure the model with `SOFIA_MODEL_BASE_URL`, `SOFIA_MODEL_API_KEY`, and `SOFIA_MODEL_NAME`. The API does not create desktop or browser capabilities by default. Set `SOFIA_TOOL_ROOT` to an existing project directory to compose the local file/process adapter behind the centralized policy gateway. For browser automation, install the Playwright Python package and Chromium in the service image, then set `SOFIA_BROWSER_PROXY_URL` to the egress proxy address and `SOFIA_BROWSER_EGRESS_PROXY_VERIFIED=true` after configuring that proxy; `SOFIA_BROWSER_HEADLESS=true` is the default. With `SOFIA_TOOL_ROOT` configured, the app injects this browser runtime into the existing Tool Gateway automatically. Browser tools are omitted when no browser proxy URL is configured. The default policy blocks shell and network operations; file writes are gated by a persistent owner-scoped approval inbox (`GET /v1/tool-approvals`, then `POST /v1/tool-approvals/{id}/decision` with `{"approve":true}` or `false`); approvals expire, are bound to the exact tool input hash, and can be consumed once. The inbox returns a redacted preview of the exact arguments so the owner can inspect the intended change. Custom approval handlers may still be injected. Linux terminal execution can be enabled only with `SOFIA_SANDBOX_ENABLED=true`, an existing `SOFIA_TOOL_ROOT`, Bubblewrap (`bwrap`) and util-linux `prlimit` installed in the host image, and the Sofia service must run as a non-root user; optionally set `SOFIA_SANDBOX_BWRAP_PATH` and `SOFIA_SANDBOX_PRLIMIT_PATH` to their absolute paths. Then set `SOFIA_ALLOW_SHELL=true`. The runner creates a fresh mount/user/PID/network namespace, exposes the configured project root as the only writable project mount, masks configured secret/metadata paths such as `.env`, `.git`, and `.sofia/secrets`; preinstalled `node_modules` remains read-only for build/test commands, and common host credential/state directories are hidden. It clears inherited environment variables and applies CPU, address-space, process-count, file-size, open-file, timeout, and output limits. Network is always disabled for `terminal.run`; do not enable shell execution for untrusted workloads on a shared host. Missing Bubblewrap or `prlimit` fails startup rather than falling back to host execution. This is a single-host Linux isolation layer and is not a VM or a multi-tenant hostile-code boundary. Injected custom process runners remain the host's responsibility. Set `SOFIA_AUDIT_SECRET` to at least 32 random bytes to enable the built-in single-host SQLite HMAC audit sink at `SOFIA_STATE_DIR/security-audit.sqlite3`; the HMAC chain detects tampering but does not encrypt event data. Keep the database access-restricted and back it up with the secret stored separately. Production project-tool composition fails closed without an audit sink. Alternatively, inject a fully composed `RegistryToolGateway` directly. Check `GET /ready` before sending tasks. `GET /health` is liveness only.

Durable queue example:

```bash
curl -X POST http://localhost:8000/v1/jobs \\
  -H "Authorization: Bearer $SOFIA_API_BEARER_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"task":"Run a repository audit"}'

curl http://localhost:8000/v1/jobs \\
  -H "Authorization: Bearer $SOFIA_API_BEARER_TOKEN"
```

The job API persists and manages jobs. To execute queued jobs in the API process, explicitly set `SOFIA_WORKER_ENABLED=true`, configure a model, and compose a policy-controlled Tool Gateway in the host application. Tune `SOFIA_WORKER_POLL_INTERVAL` (default `1.0`) and `SOFIA_WORKER_LEASE_SECONDS` (default `30`). The worker remains disabled by default; readiness reports a missing durable worker if enabled without a Brain and Tool Gateway. Expired worker leases are marked failed with an uncertain outcome and are never replayed automatically; an owner must reconcile external side effects before requeue. Use one API/worker process with the SQLite database on a persistent Railway volume; do not scale this SQLite queue across multiple hosts.

Example synchronous run:

```bash
curl -X POST http://localhost:8000/v1/runs \
  -H "Authorization: Bearer $SOFIA_API_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"task":"Summarize the current project status"}'
```

## Railway Python runtime deployment

The repository includes a Python/Rust Docker image and `railway.toml`. For a Railway
service that intentionally runs this migration target:

1. Attach a persistent Railway volume mounted at `/var/lib/sofia`; the SQLite job,
   run-event, approval, army, and audit databases must not live on the ephemeral
   container filesystem.
2. Keep this service at one replica while using SQLite. Multi-replica or multi-host
   workers require a shared transactional database implementation first.
3. Set `SOFIA_API_BEARER_TOKEN`, `SOFIA_MODEL_BASE_URL`,
   `SOFIA_MODEL_API_KEY`, and `SOFIA_MODEL_NAME`.
4. Set `SOFIA_WORKER_ENABLED=true` only when the Brain and Tool Gateway are
   configured. Set `SOFIA_TOOL_ROOT` only to the intended project root.
5. For browser automation, set `SOFIA_ALLOW_BROWSER=true`,
   `SOFIA_ALLOW_NETWORK=true`, and a restrictive `SOFIA_ALLOWED_HOSTS` list;
   configure `SOFIA_BROWSER_PROXY_URL` to an actual SSRF-resistant egress proxy
   and set `SOFIA_BROWSER_EGRESS_PROXY_VERIFIED=true` only after verifying DNS
   pinning, redirect checks, CONNECT destinations, and private/metadata address
   blocking at the proxy. The container installs Playwright and Chromium; it does
   not provide or certify the egress proxy.
6. Confirm `GET /ready` reports `ready: true` and inspect its component statuses.
   Railway's configured health check uses `/health` for liveness; it is not a
   substitute for the readiness response.

The Dockerfile is an explicit Python migration deployment target. Do not switch the
existing production Railway service to this image until the intended Railway project,
volume, secrets, proxy, and staging environment have been confirmed and smoke-tested.

## Durable job checkpoints and recovery

The worker persists a bounded checkpoint before Brain execution and after a result
is produced. If a process exits after persisting the completed result but before
finalizing the job row, the next worker reconciles that result without executing the
task again. If a worker disappears while a Brain/browser operation is still running,
the job is marked `interrupted_uncertain` and is not replayed automatically: browser
sessions are process-local and external side effects may already have occurred.
An owner must inspect the external system and explicitly reconcile before requeueing.
This is crash-safe result finalization, not transparent restoration of a live browser
session or arbitrary in-flight model execution.

## Still to port / verify

Complete API/SDK route parity, production model-provider adapters, the full Brain graph/replanning/verifier/recovery pipeline, checkpoint resume, production-grade egress proxy and Playwright integration, OS-specific desktop drivers, Telegram/Discord transports and private delivery, rate limiting/deduplication, encrypted audit payload storage (the current HMAC chain provides integrity only), persistent owner-approved approval workflow (implemented for local project tools), Bubblewrap deployment smoke test on the target Railway image (including user-namespace availability), complete skills compatibility, Docker/Railway deployment and operational smoke tests.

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

Do not switch Railway or remove TypeScript until all current capabilities have equivalent tests and the staging deployment passes.
