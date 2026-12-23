# Python + Rust migration target

Python is the primary application/runtime target. Rust is a separate native core crate for deterministic, performance-sensitive primitives. The migration remains additive until parity gates pass.

## Implemented on this branch

- Typed environment policy matching Sofia's existing effect categories and conservative defaults.
- Tool registry with the `browser.navigate` compatibility alias.
- JSON-schema-subset input validation and one centralized asynchronous Tool Gateway.
- Tool permission enforcement, approval gate for writes/shell/destructive effects, immutable input snapshot, evidence IDs, and audit sink interface.
- Bounded Brain execution with dependency-ordered plans, cancellation, timeouts, state events, and execution limits.
- Rust core crate with mirrored effect classification, SHA-256 helper, and unit tests; Python fallback remains available.
- FastAPI health endpoint.
- Opt-in desktop host tools for screen capture, allowlisted app launch, and approved input control; authority is bound to a local host principal.
- Versioned skill package registry and verified-only skill dispatcher with trusted approval checks, bounded execution, cancellation, and trace events.
- Browser tool adapter with URL policy, bounded page operations, session cleanup, and a Playwright runtime that only launches through an explicitly verified SSRF-resistant egress proxy.

## Still to port

API/SDK route parity, production model-provider adapters, the complete Brain graph/replanning/verifier/recovery pipeline, checkpoint resume, browser egress proxy and Playwright runtime, desktop runtime, Telegram/Discord transports and delivery, rate limiting/deduplication, full audit persistence, isolated process/container sandbox, skills compatibility, Docker/Railway deployment and operational smoke tests.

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
