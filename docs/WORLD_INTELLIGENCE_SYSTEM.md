# Sofia World Intelligence System

## Purpose

An evidence-ingestion and research-prioritisation layer inside the existing Sofia Python runtime. It tracks explicitly configured public AI, agent, coding, robotics, security, and open-source feeds; preserves provenance; deduplicates reports; and produces ranked briefings for the existing Brain and self-development workflow.

This is additive. It does not replace the Brain, memory, skills, Agent Army, model router, or execution gateway.

## Implemented foundation

- Explicit source registry supplied by the host application.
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
    Brain Research Input (read-only proposal)
          |
          v
    Human-reviewed development proposal
          |
          v
    Existing self-development / GitHub workflow

## Python integration

Import WorldIntelligence, WorldIntelligenceStore, and IntelligenceSource from sofia_runtime.world_intelligence. Configure each feed with a stable source_id, canonical name, HTTPS feed_url, exact allowed_host, and topic keywords. Call collect() from an async host task, then build_digest() to produce a ranked evidence report.

The hostname in any example must be verified before production use. No unverified source catalogue is bundled or enabled by default.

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

### Phase 2 — Verified source catalogue
Curated official feeds, source health monitoring, last-success timestamps, and source review workflow.

### Phase 3 — Research synthesis
Use the existing configured model router to cluster evidence, compare claims, identify disagreement, and generate Thai/English briefings. Every factual claim must link to supporting evidence; separate fact, inference, and forecast.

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
- [ ] Verified production source catalogue.
- [ ] Scheduled collection through existing durable jobs.
- [ ] LLM synthesis with claim-level citations.
- [ ] Human-approved GitHub proposal workflow.
- [ ] Private Telegram reporting smoke test.
- [ ] Operational metrics and evaluation baseline.
