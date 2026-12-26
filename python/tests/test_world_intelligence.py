from __future__ import annotations

import pytest

from sofia_runtime.world_intelligence import (
    IntelligenceSource, WorldIntelligenceStore, parse_feed, rank_item,
)


def make_source(**changes: object) -> IntelligenceSource:
    values: dict[str, object] = {
        "source_id": "ai-news", "name": "AI News",
        "feed_url": "https://example.org/feed.xml", "allowed_host": "example.org",
        "topics": ("agent", "research", "security"),
    }
    values.update(changes)
    return IntelligenceSource(**values)  # type: ignore[arg-type]


def test_source_requires_exact_https_host() -> None:
    make_source().validate()
    with pytest.raises(ValueError):
        make_source(feed_url="http://example.org/feed").validate()
    with pytest.raises(ValueError):
        make_source(feed_url="https://example.org.attacker.test/feed").validate()


def test_parse_rss_and_reject_unsafe_links() -> None:
    payload = b"""<rss><channel><item><title>Agent research benchmark</title>
    <link>https://example.org/post/1</link><description>Security update</description>
    </item><item><title>Bad</title><link>javascript:alert(1)</link></item></channel></rss>"""
    items = parse_feed(payload)
    assert len(items) == 1
    assert items[0]["url"] == "https://example.org/post/1"


def test_parse_atom() -> None:
    payload = b"""<feed xmlns="http://www.w3.org/2005/Atom"><entry>
    <title>Agent release</title><link href="https://example.org/a"/>
    <summary>New research</summary></entry></feed>"""
    assert parse_feed(payload)[0]["url"] == "https://example.org/a"


def test_parser_bounds_and_rejects_invalid_xml() -> None:
    with pytest.raises(ValueError):
        parse_feed(b"x" * 2_000_001)
    with pytest.raises(ValueError):
        parse_feed(b"<broken>")


def test_ranking_is_deterministic() -> None:
    score, topics = rank_item("Agent security research", "New benchmark", make_source().topics)
    assert score == 0.85
    assert topics == ("agent", "research", "security")


def test_store_deduplicates_and_keeps_evidence(tmp_path) -> None:
    store = WorldIntelligenceStore(tmp_path / "world.sqlite3")
    source = make_source()
    entry = {"title": "Agent research release", "url": "https://example.org/a",
             "summary": "Research release for agents", "published_at": None}
    assert store.add_items(source, [entry], "2026-12-24T00:00:00+00:00") == (1, 0)
    assert store.add_items(source, [entry], "2026-12-24T00:01:00+00:00") == (0, 1)
    items = store.latest(min_relevance=0.25)
    assert len(items) == 1
    assert len(items[0].evidence_hash) == 64
    assert items[0].source_id == "ai-news"


@pytest.mark.asyncio
async def test_collector_rejects_client_that_follows_redirects(tmp_path) -> None:
    import httpx

    from sofia_runtime.world_intelligence import WorldIntelligence

    store = WorldIntelligenceStore(tmp_path / "world.sqlite3")
    collector = WorldIntelligence(store, [make_source()])
    async with httpx.AsyncClient(follow_redirects=True) as client:
        with pytest.raises(ValueError, match="disable redirects"):
            await collector.collect(client)


def test_catalogue_candidates_are_disabled_and_exact_host_validated() -> None:
    from sofia_runtime.source_catalog import build_candidate_sources, list_source_candidates

    candidates = list_source_candidates()
    sources = build_candidate_sources()
    assert len(candidates) == 5
    assert len(sources) == 5
    assert all(not source.enabled for source in sources)
    for source in sources:
        source.validate()
    assert build_candidate_sources(include_disabled=False) == ()


def test_source_status_tracks_last_success_without_erasing_it_on_failure(tmp_path) -> None:
    store = WorldIntelligenceStore(tmp_path / "world.sqlite3")
    source = make_source()
    store.record_source(source, "2026-12-24T01:00:00+00:00", succeeded=True)
    store.record_source(
        source, "2026-12-24T02:00:00+00:00", "temporary upstream error",
    )
    status = store.source_status()[0]
    assert status["checked_at"] == "2026-12-24T02:00:00+00:00"
    assert status["last_error"] == "temporary upstream error"
    assert status["last_success_at"] == "2026-12-24T01:00:00+00:00"


@pytest.mark.asyncio
async def test_collector_rejects_oversized_stream_before_parsing(tmp_path) -> None:
    import httpx

    from sofia_runtime.world_intelligence import MAX_FEED_BYTES, WorldIntelligence

    source = make_source()
    store = WorldIntelligenceStore(tmp_path / "world.sqlite3")

    async def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            headers={"Content-Length": str(MAX_FEED_BYTES + 1)},
            content=b"x" * (MAX_FEED_BYTES + 1),
            request=request,
        )

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        results = await WorldIntelligence(store, [source]).collect(client)

    assert results[0].errors == ("Feed exceeds maximum size",)
    status = store.source_status()[0]
    assert status["last_success_at"] is None
    assert status["last_error"] == "Feed exceeds maximum size"


def test_store_search_matches_all_terms_and_preserves_provenance(tmp_path) -> None:
    store = WorldIntelligenceStore(tmp_path / "world.sqlite3")
    source = make_source()
    store.add_items(source, [
        {"title": "Agent security research", "url": "https://example.org/a",
         "summary": "A new benchmark", "published_at": None},
        {"title": "Agent release", "url": "https://example.org/b",
         "summary": "A product update", "published_at": None},
    ], "2026-12-24T00:00:00+00:00")

    results = store.search("agent security")

    assert len(results) == 1
    assert results[0].title == "Agent security research"
    assert results[0].source_id == source.source_id
    assert len(results[0].evidence_hash) == 64


def test_store_search_rejects_empty_terms_and_unbounded_limits(tmp_path) -> None:
    store = WorldIntelligenceStore(tmp_path / "world.sqlite3")
    with pytest.raises(ValueError, match="at least one term"):
        store.search("  ")
    with pytest.raises(ValueError, match="limit"):
        store.search("agent", limit=101)
