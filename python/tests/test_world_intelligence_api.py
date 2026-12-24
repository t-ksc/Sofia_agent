from __future__ import annotations

from fastapi.testclient import TestClient

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.world_intelligence import IntelligenceSource, WorldIntelligenceStore


def make_settings(tmp_path):
    return Settings(
        _env_file=None,
        api_bearer_token="test-secret",
        api_principal_id="owner",
        state_dir=str(tmp_path),
    )


def test_intelligence_routes_require_authentication(tmp_path):
    client = TestClient(create_app(make_settings(tmp_path)))

    response = client.get("/v1/intelligence/sources")

    assert response.status_code == 401


def test_intelligence_catalogue_is_visible_but_not_implicitly_enabled(tmp_path):
    client = TestClient(create_app(make_settings(tmp_path)))
    headers = {"Authorization": "Bearer test-secret"}

    response = client.get("/v1/intelligence/sources", headers=headers)

    assert response.status_code == 200
    body = response.json()
    assert body["configured"] == []
    assert len(body["candidates"]) == 5
    assert all(candidate["enabled"] is False for candidate in body["candidates"])


def test_collection_requires_explicit_host_configured_source(tmp_path):
    client = TestClient(create_app(make_settings(tmp_path)))
    headers = {"Authorization": "Bearer test-secret"}

    response = client.post("/v1/intelligence/collect", headers=headers)

    assert response.status_code == 409
    assert "No enabled" in response.json()["detail"]


def test_digest_reads_persistent_evidence_store(tmp_path):
    source = IntelligenceSource(
        source_id="test-source",
        name="Test Source",
        feed_url="https://example.org/feed.xml",
        allowed_host="example.org",
        topics=("agent",),
        enabled=True,
    )
    store = WorldIntelligenceStore(tmp_path / "world.sqlite3")
    store.add_items(
        source,
        [{
            "title": "Agent research release",
            "url": "https://example.org/article",
            "summary": "A research update about an agent",
            "published_at": None,
        }],
        "2026-12-24T00:00:00+00:00",
    )
    client = TestClient(create_app(
        make_settings(tmp_path),
        world_intelligence_sources=(source,),
        world_intelligence_store=store,
    ))
    headers = {"Authorization": "Bearer test-secret"}

    response = client.get("/v1/intelligence/digest", headers=headers)

    assert response.status_code == 200
    body = response.json()
    assert body["item_count"] == 1
    assert body["items"][0]["source_id"] == "test-source"
    assert len(body["items"][0]["evidence_hash"]) == 64


def test_intelligence_search_is_authenticated_and_returns_evidence_provenance(tmp_path):
    source = IntelligenceSource(
        source_id="test-source",
        name="Test Source",
        feed_url="https://example.org/feed.xml",
        allowed_host="example.org",
        topics=("agent",),
        enabled=True,
    )
    store = WorldIntelligenceStore(tmp_path / "world.sqlite3")
    store.add_items(source, [{
        "title": "Agent security research",
        "url": "https://example.org/article",
        "summary": "A research update",
        "published_at": None,
    }], "2026-12-24T00:00:00+00:00")
    client = TestClient(create_app(
        make_settings(tmp_path),
        world_intelligence_sources=(source,),
        world_intelligence_store=store,
    ))

    unauthorized = client.get("/v1/intelligence/search", params={"q": "agent"})
    assert unauthorized.status_code == 401

    response = client.get(
        "/v1/intelligence/search",
        params={"q": "agent security"},
        headers={"Authorization": "Bearer test-secret"},
    )
    assert response.status_code == 200
    body = response.json()
    assert body["result_count"] == 1
    assert body["items"][0]["source_id"] == "test-source"
    assert len(body["items"][0]["evidence_hash"]) == 64
    assert body["scope"] == "most recent 500 stored evidence records"


def test_intelligence_search_rejects_query_without_search_terms(tmp_path):
    client = TestClient(create_app(make_settings(tmp_path)))
    response = client.get(
        "/v1/intelligence/search",
        params={"q": "!!"},
        headers={"Authorization": "Bearer test-secret"},
    )
    assert response.status_code == 422
