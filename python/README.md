# Python + Rust migration target

This directory is the additive Python runtime target for Sofia Agent. It does **not** replace the current TypeScript runtime yet.

## Current state

- Python package metadata and strict lint/type-check settings are established.
- A minimal FastAPI health endpoint is provided for runtime bring-up.
- Existing TypeScript API, Brain, tool gateway, messaging adapters, browser/desktop integrations, persistence, and tests remain authoritative.
- No production Railway service is switched by this branch.

## Migration completion gates

The migration is complete only when each existing capability has a mapped Python implementation, compatibility tests demonstrate equivalent behavior, security/policy tests pass, and the full CI suite passes. Do not delete or disable TypeScript modules before their replacements pass those gates.

## Run locally

```bash
python -m venv .venv
. .venv/bin/activate
python -m pip install -e '.[dev]'
uvicorn sofia_runtime.app:app --app-dir python --reload
pytest
```

The current API shell is intentionally limited to health reporting; it is not yet a feature-complete Sofia Agent.
