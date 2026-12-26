from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.development_proposals import (
    DevelopmentProposalEngine, ProposalError, SQLiteDevelopmentProposalStore,
    validate_target_path,
)
from sofia_runtime.world_intelligence import IntelligenceItem, IntelligenceSource, WorldIntelligenceStore


def item():
    return IntelligenceItem(
        item_id="evidence-1", source_id="source-a", source_name="Publisher",
        title="Agent research update", url="https://example.org/report",
        summary="Evidence about Sofia agent development", published_at=None,
        retrieved_at="2026-12-24T00:00:00+00:00", topics=("agent",),
        relevance=0.8, evidence_hash="a" * 64,
    )


class Provider:
    def __init__(self, payload):
        self.payload = payload
    async def complete(self, messages, *, temperature=0.0, max_tokens=4096):
        return json.dumps(self.payload)


def valid_payload():
    return {
        "title": "Improve agent reliability",
        "summary": "Add bounded reliability reporting based on evidence.",
        "target_files": ["python/sofia_runtime/worker.py", "docs/OPERATIONS.md"],
        "rationale": "Evidence suggests reliability work should be prioritized.",
        "expected_impact": "Clearer failure diagnosis.",
        "risk_level": "medium",
        "risk_mitigations": ["Keep existing worker behavior unchanged."],
        "tests_to_add_or_run": ["Add regression tests for worker retries."],
        "evidence_ids": ["evidence-1"],
        "acceptance_criteria": ["Failure causes are recorded without losing job state."],
    }


@pytest.mark.asyncio
async def test_engine_creates_evidence_linked_review_only_proposal():
    proposal = await DevelopmentProposalEngine(Provider(valid_payload())).propose(
        "Improve reliability", [item()]
    )
    assert proposal["status"] == "proposed"
    assert proposal["evidence_ids"] == ["evidence-1"]
    assert proposal["applied"] is False


@pytest.mark.asyncio
async def test_engine_rejects_unknown_evidence_and_path_traversal():
    bad_evidence = valid_payload()
    bad_evidence["evidence_ids"] = ["unknown"]
    with pytest.raises(ProposalError):
        await DevelopmentProposalEngine(Provider(bad_evidence)).propose("Improve", [item()])
    bad_path = valid_payload()
    bad_path["target_files"] = ["../../.env"]
    with pytest.raises(ProposalError):
        await DevelopmentProposalEngine(Provider(bad_path)).propose("Improve", [item()])


@pytest.mark.parametrize("path", [
    "/etc/passwd", "../secret.txt", "python/../../x.py", ".env",
    "python/.git/config", "node_modules/pkg/index.js", "src/private_key.pem",
])
def test_target_path_validator_rejects_protected_paths(path):
    with pytest.raises(ProposalError):
        validate_target_path(path)


def test_store_decision_never_applies_code(tmp_path):
    proposal = {
        "proposal_id": "proposal-1", "created_at": "2026-12-24T00:00:00+00:00",
        "status": "proposed", "applied": False,
    }
    store = SQLiteDevelopmentProposalStore(tmp_path / "proposals.sqlite3")
    store.create(proposal, "owner")
    approved = store.decide("proposal-1", "owner", "approve")
    assert approved["status"] == "approved"
    assert approved["applied"] is False


def make_settings(tmp_path, principal="owner", owner_token="owner-secret"):
    return Settings(
        _env_file=None, api_bearer_token="test-secret",
        api_principal_id=principal, development_owner_token=owner_token,
        state_dir=str(tmp_path),
    )


def test_proposal_api_requires_authentication_and_owner_for_decisions(tmp_path):
    source = IntelligenceSource(
        source_id="source-a", name="Publisher", feed_url="https://example.org/feed.xml",
        allowed_host="example.org", topics=("agent",), enabled=True,
    )
    evidence_store = WorldIntelligenceStore(tmp_path / "world.sqlite3")
    evidence_store.add_items(source, [{
        "title": "Agent research update", "url": "https://example.org/report",
        "summary": "Evidence about Sofia agent development", "published_at": None,
    }], "2026-12-24T00:00:00+00:00")
    actual = evidence_store.search("agent research")[0]
    payload = valid_payload()
    payload["evidence_ids"] = [actual.item_id]
    provider = Provider(payload)
    app = create_app(
        make_settings(tmp_path), world_intelligence_store=evidence_store,
        research_provider=provider,
    )
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-secret"}
    assert client.post("/v1/development/proposals", params={"q": "agent research"},
                       headers={}).status_code == 401
    assert client.post("/v1/development/proposals", params={"q": "agent research"},
                       headers=headers).status_code == 403
    created = client.post("/v1/development/proposals", params={"q": "agent research"},
                          headers={**headers, "X-Sofia-Owner-Token": "owner-secret"})
    assert created.status_code == 201
    proposal_id = created.json()["proposal_id"]
    assert client.get("/v1/development/proposals", headers=headers).status_code == 403
    owner_headers = {**headers, "X-Sofia-Owner-Token": "owner-secret"}
    assert client.get("/v1/development/proposals", headers=owner_headers).status_code == 200
    assert client.get(f"/v1/development/proposals/{proposal_id}", headers=headers).status_code == 403
    assert client.get(f"/v1/development/proposals/{proposal_id}", headers=owner_headers).status_code == 200
    decision = client.post(
        f"/v1/development/proposals/{proposal_id}/decision",
        json={"decision": "approve"}, headers={**headers, "X-Sofia-Owner-Token": "owner-secret"},
    )
    assert decision.status_code == 200
    assert decision.json()["applied"] is False


def test_existing_api_owner_credential_is_sufficient_when_optional_owner_token_is_unset(tmp_path):
    settings = make_settings(tmp_path, owner_token="")
    store = SQLiteDevelopmentProposalStore(tmp_path / "proposals.sqlite3")
    store.create({
        "proposal_id": "proposal-2", "created_at": "2026-12-24T00:00:00+00:00",
        "status": "proposed", "applied": False,
    }, "owner")
    client = TestClient(create_app(settings))
    response = client.post(
        "/v1/development/proposals/proposal-2/decision",
        json={"decision": "approve"},
        headers={"Authorization": "Bearer test-secret"},
    )
    assert response.status_code == 200
    assert response.json()["applied"] is False



@pytest.mark.asyncio
async def test_engine_rejects_malformed_or_oversized_provider_output():
    class RawProvider:
        def __init__(self, value):
            self.value = value
        async def complete(self, messages, *, temperature=0.0, max_tokens=4096):
            return self.value

    with pytest.raises(ProposalError):
        await DevelopmentProposalEngine(RawProvider("not-json")).propose("Improve", [item()])
    with pytest.raises(ProposalError):
        await DevelopmentProposalEngine(RawProvider("x" * 128_001)).propose("Improve", [item()])


@pytest.mark.asyncio
async def test_engine_rejects_non_string_risk_level():
    payload = valid_payload()
    payload["risk_level"] = []
    with pytest.raises(ProposalError):
        await DevelopmentProposalEngine(Provider(payload)).propose("Improve", [item()])


def test_store_isolates_proposals_by_owner_principal(tmp_path):
    store = SQLiteDevelopmentProposalStore(tmp_path / "proposals.sqlite3")
    store.create({
        "proposal_id": "private-proposal", "created_at": "2026-12-24T00:00:00+00:00",
        "status": "proposed", "applied": False,
    }, "owner-a")
    assert store.get("private-proposal", "owner-b") is None
    assert store.list("owner-b") == []
    assert store.decide("private-proposal", "owner-b", "approve") is None
    assert store.get("private-proposal", "owner-a")["status"] == "proposed"
