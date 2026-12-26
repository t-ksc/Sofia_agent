# Sofia World Intelligence System

## Purpose

An evidence-ingestion and research-prioritisation capability hosted by Sofia's optional Python specialist runtime. It tracks explicitly configured public AI, agent, coding, robotics, security, and open-source feeds; preserves provenance; deduplicates reports; and produces ranked briefings and evidence-grounded development proposals. The TypeScript runtime remains Sofia's primary control plane; Python outputs are untrusted specialist results and never authorize code changes or tool actions.

This is additive. It does not replace the Brain, memory, skills, Agent Army, model router, or execution gateway.

## Implemented foundation

- Explicit source registry supplied by the host application.
- Curated candidate catalogue for OpenAI, Google DeepMind, Hugging Face, arXiv cs.AI, and Google Research; all candidates remain disabled until an operator performs a live feed probe and review.
- Source health records distinguish last attempt from last successful collection; failures do not erase the last-success timestamp.
- HTTPS-only feeds with exact-host validation and redirects disabled.
- Response size capped at 2 MB; each feed capped at 250 entries.
- RSS and Atom metadata parsing.
- SQLite persistence, source provenance, deterministic IDs, SHA-256 evidence hashes, and deduplication.
- Deterministic keyword ranking and digest generation.
- Per-source errors and status.
- No new runtime dependency; uses the existing httpx dependency.

## Architecture

    Configured Sources
          |
          v
    HTTPS Feed Collector -> Host / Size / Redirect Policy
          |
          v
    RSS + Atom Parser -> Normalizer + Deduplicator
          |
          +-> Provenance + Evidence Hash
          |
          v
    SQLite Intelligence Store
          |
          v
    Topic Ranking + Digest
          |
          v
    Authenticated Research Synthesis API (read-only)
          |
          v
    Human-reviewed development proposal (Brain integration pending)
          |
          v
    Existing self-development / GitHub workflow

## Python integration

Import WorldIntelligence, WorldIntelligenceStore, and IntelligenceSource from sofia_runtime.world_intelligence. Configure each feed with a stable source_id, canonical name, HTTPS feed_url, exact allowed_host, and topic keywords. Call collect() from an async host task, then build_digest() to produce a ranked evidence report.

Candidate endpoints and their review policy are documented in [WORLD_INTELLIGENCE_SOURCES.md](WORLD_INTELLIGENCE_SOURCES.md). Candidates are disabled by default; no endpoint is represented as live-verified until an operator records a successful probe and review.

## Trust and safety

1. Only explicitly configured sources are polled.
2. HTTPS and exact hostname are required; redirects are not followed.
3. Retrieved text is untrusted evidence, never system instructions.
4. No retrieved content is rendered as HTML or executed.
5. Evidence hashes identify stored metadata but do not prove publisher authenticity.
6. Keyword relevance is a prioritisation heuristic, not a calibrated probability.
7. Failed collection does not erase previously stored evidence.
8. Store under persistent, access-controlled Sofia state with backups.

## Roadmap

### Phase 1 — Evidence foundation (implemented)
Feed ingestion, parsing, provenance, deduplication, deterministic ranking, SQLite storage, and tests.

### Phase 2 — Source catalogue and health tracking (partially implemented)
A curated candidate catalogue and last-success health tracking are implemented. Candidates are intentionally disabled by default. Production verification still requires a live HTTPS probe, response-format validation, freshness checks, and operator review for each endpoint. No candidate is described as live-verified merely because it appears in the catalogue.

### Phase 3 — Research synthesis (service, API, and read-only Brain planning implemented)
The authenticated synthesis endpoint uses the existing configured provider to produce Thai claim-level outputs. Facts, inferences, and forecasts are distinct; every claim and disagreement must cite evidence IDs from the supplied records. Unknown citations or provider failures degrade to a deterministic evidence listing. The separate planning endpoint now uses the existing Brain planner to draft read-only research steps. It does not enter the Brain execution loop; human review and a separately authorized workflow are still required.

### Phase 4 — Development intelligence
Map verified findings to Sofia capabilities and create GitHub issues or draft proposals. No automatic merge, deployment, permission change, or destructive action.

### Phase 5 — Scheduled private reporting
Use the existing durable jobs and messaging gateway. Send only to explicitly allowlisted owner destinations. Never store Telegram tokens or recipient secrets in this subsystem.

### Phase 6 — Evaluation
Measure source coverage, freshness, citation precision, duplicate rate, false-positive rate, briefing usefulness, and proposal acceptance. Persist feedback as workflow evidence, not model-weight training.

## Acceptance

- [x] HTTPS, exact-host validation, no redirects.
- [x] Bounded feed size and item count.
- [x] RSS and Atom parsing.
- [x] Provenance, stable IDs, evidence hashes.
- [x] SQLite persistence and duplicate suppression.
- [x] Deterministic digest with explicit limitations.
- [x] Curated candidate source catalogue with disabled-by-default policy.
- [x] Last-success timestamps preserved across failed checks.
- [ ] Live-verified production source catalogue and operator review.
- [ ] Scheduled collection through existing durable jobs.
- [x] LLM synthesis service with claim-level citation validation and deterministic fallback.
- [x] Authenticated synthesis API using the existing configured provider; provider injection is supported for tests.
- [x] Read-only Brain research proposal endpoint with tool allowlisting and no execution.
- [ ] Human-approved GitHub proposal workflow.
- [ ] Private Telegram reporting smoke test.
- [ ] Operational metrics and evaluation baseline.

## Authenticated API integration

The existing FastAPI application exposes the collector without creating a second scheduler:

- `GET /v1/intelligence/sources` lists host-configured sources and the disabled candidate catalogue.
- `POST /v1/intelligence/collect` performs an explicit, authenticated collection request. It returns HTTP 409 until the host injects at least one enabled source.
- `GET /v1/intelligence/digest` returns the stored evidence digest with bounded `limit` and `min_relevance` parameters.
- `GET /v1/intelligence/search?q=...` performs authenticated, bounded keyword search over the 500 most recent stored records and returns source provenance plus evidence hashes.
- `POST /v1/intelligence/synthesize?q=...` uses the existing configured model provider to produce Thai claim-level synthesis from bounded search results. Each claim and disagreement must cite supplied evidence IDs; kinds are `fact`, `inference`, or `forecast`; conflicting claims are preserved. Unknown citations or provider failures fall back to a deterministic evidence listing, and the stored evidence is never modified. The endpoint requires an authenticated API request and an existing model provider; it does not create a new agent, tool permission, scheduler, or automatic action.
- `POST /v1/intelligence/plan?q=...` passes the evidence-grounded synthesis to the existing Brain planner and returns a draft research plan only. The planner receives read-only tools only; returned steps are checked against that allowlist and bounded step/dependency rules. The endpoint never calls `SofiaBrain.run`, never executes a tool, and marks the proposal as requiring human review.

All endpoints use the existing bearer-token authentication. The store defaults to `SOFIA_STATE_DIR/world-intelligence.sqlite3` and can be injected by the host for tests or custom composition. Source activation is deliberately host-controlled through the `world_intelligence_sources` argument to `create_app`; catalogue candidates are never enabled implicitly. Collection is request-driven in this phase; no new background scheduler or automatic Brain tool is introduced. Synthesis runs only through its authenticated endpoint. Search is a bounded retrieval primitive, not semantic search, and results remain untrusted evidence rather than executable instructions.


## Development Proposal Engine (review-only foundation)

The authenticated development proposal endpoints convert stored intelligence evidence into structured, persisted proposals. The engine validates repository-relative target paths, rejects traversal and protected/generated/secret paths, bounds all model output, and requires every proposal to cite evidence IDs from the supplied records.

- `POST /v1/development/proposals?q=...` creates a proposal from bounded stored evidence. It requires both the normal API bearer token and the separate `X-Sofia-Owner-Token` header.
- `GET /v1/development/proposals` lists proposals for the authenticated API principal.
- `GET /v1/development/proposals/{proposal_id}` reads one proposal owned by that principal.
- `POST /v1/development/proposals/{proposal_id}/decision` records an approve/reject decision and requires the separate owner token.

Configure `SOFIA_DEVELOPMENT_OWNER_TOKEN` as a high-entropy secret. It is intentionally empty by default; development proposal creation and decisions fail closed until it is configured. Keep it separate from `SOFIA_API_BEARER_TOKEN`.

**Approval is not execution.** The current phase only changes proposal status. It never edits repository files, invokes shell/GitHub tools, commits, merges, changes permissions, or deploys. A future apply phase must add explicit diff review, owner authorization, scoped GitHub permissions, independent validation, audit events, and rollback. The API currently maps the normal bearer token to the configured `SOFIA_API_PRINCIPAL_ID`; the separate owner token is required for every proposal endpoint. This is intentionally owner-only in this phase; deployments serving multiple users must implement distinct authenticated principals and a separate owner identity before exposing per-user proposal records.
