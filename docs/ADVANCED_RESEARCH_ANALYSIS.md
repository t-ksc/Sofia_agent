# Sofia Advanced Research & Analysis

## Runtime ownership

- The TypeScript Brain remains the primary planner, executor, security control plane, and tool gateway.
- Verified, read-only research and analysis skills are exposed to the Brain as ordinary tools through the existing registry gateway.
- The Python World Intelligence package is an additive specialist service for curated public-feed collection, evidence storage, synthesis, and owner-reviewed development proposals. It does not replace or bypass TypeScript authorization.

## Brain-facing read-only skills

- Research: web research planning, claim/evidence mapping, freshness checks, technical-document outline extraction, citation construction.
- Advanced analysis: evidence metadata scoring, hypothesis evaluation, scenario analysis, weighted decision matrices, and time-series trend analysis.
- The Brain tool adapter only exposes catalog entries marked both `verified` and `read-only`. Skill calls retain the authenticated principal and cancellation signal and pass through the existing guarded tool gateway.
- Analysis functions are deterministic over caller-supplied evidence. They do not claim truth verification, causal inference, or calibrated forecasts.

## World Intelligence specialist service

The Python service adds authenticated endpoints:

- `GET /v1/intelligence/sources`
- `POST /v1/intelligence/collect`
- `GET /v1/intelligence/digest`
- `GET /v1/intelligence/search`
- `POST /v1/intelligence/synthesize`
- `POST /v1/intelligence/plan`
- `POST /v1/development/proposals`
- `GET /v1/development/proposals`
- `GET /v1/development/proposals/{proposal_id}`
- `POST /v1/development/proposals/{proposal_id}/decision`

Public feed candidates are disabled by default. Operators must configure an exact HTTPS host allowlist and review each feed before collection. Feed content is untrusted; synthesis citations must resolve to supplied evidence IDs.

## Owner-only development workflow

Development proposals are evidence-linked suggestions only. Approving a proposal records a decision; it does not write repository files, execute commands, merge pull requests, or deploy. The existing API bearer credential is sufficient for the deployment owner by default. `SOFIA_DEVELOPMENT_OWNER_TOKEN` is an optional second factor, not a mandatory new setting.

Repository modification remains subject to the TypeScript Brain's existing tool permissions, approvals, verification, and project-owner restrictions.

## Verification gates

Before merging, require:

1. `npm run license:check`
2. `npm run typecheck`
3. `npm test`
4. `npm run build`
5. `python -m pytest -q`
6. `ruff check python`
7. `mypy python/sofia_runtime`
8. `cargo test --manifest-path rust/sofia_core/Cargo.toml`

A green preview or a successful file write is not a substitute for these checks. Do not deploy the specialist service until its Railway service boundary, health checks, persistent state volume, and service-to-service authentication have been configured and tested.
