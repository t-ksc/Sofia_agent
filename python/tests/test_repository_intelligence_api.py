from fastapi.testclient import TestClient
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings


def test_repository_scan_requires_auth_and_returns_read_only_inventory(tmp_path):
    (tmp_path / "main.py").write_text("# TODO: inspect this path", encoding="utf-8")
    settings = Settings(
        api_bearer_token=SecretStr("scan-token"),
        api_principal_id="owner-1",
        tool_root=str(tmp_path),
        state_dir=str(tmp_path / ".state"),
    )
    client = TestClient(create_app(settings))

    assert client.post("/v1/development/scan").status_code == 401
    response = client.post(
        "/v1/development/scan",
        headers={"Authorization": "Bearer scan-token"},
    )
    assert response.status_code == 200
    payload = response.json()
    assert payload["read_only"] is True
    assert payload["executed_code"] is False
    assert payload["findings"][0]["path"] == "main.py"
    assert payload["findings"][0]["kind"] == "TODO"
    assert payload["source_files"] == 1
    assert payload["test_files"] == 0
    assert payload["test_coverage_signal"] == "no_test_files_detected"


def test_repository_scan_requires_configured_root(tmp_path):
    settings = Settings(
        api_bearer_token=SecretStr("scan-token"),
        api_principal_id="owner-1",
        state_dir=str(tmp_path),
    )
    client = TestClient(create_app(settings))
    response = client.post(
        "/v1/development/scan",
        headers={"Authorization": "Bearer scan-token"},
    )
    assert response.status_code == 503


def test_repository_scan_can_create_idempotent_owner_approved_proposals(tmp_path):
    (tmp_path / "module.py").write_text(
        "# TODO: isolate provider adapter\n", encoding="utf-8",
    )
    (tmp_path / "test_module.py").write_text("def test_module(): pass\n", encoding="utf-8")
    settings = Settings(
        api_bearer_token=SecretStr("scan-token"),
        api_principal_id="owner-1",
        tool_root=str(tmp_path),
        state_dir=str(tmp_path / ".state"),
    )
    client = TestClient(create_app(settings))
    headers = {"Authorization": "Bearer scan-token"}

    first = client.post("/v1/development/scan/proposals", headers=headers)
    second = client.post("/v1/development/scan/proposals", headers=headers)

    assert first.status_code == 200
    assert second.status_code == 200
    assert first.json()["approval_required"] is True
    assert first.json()["execution_started"] is False
    assert first.json()["proposal_count"] == 1
    assert len(first.json()["proposals"]) == 1
    proposal = first.json()["proposals"][0]
    assert proposal["status"] == "proposed"
    assert proposal["requires_approval"] is True
    assert second.json()["proposals"][0]["id"] == proposal["id"]
    assert len(client.get("/v1/development/tasks", headers=headers).json()["tasks"]) == 1



def test_repository_scan_proposals_are_bounded_and_prioritize_hacks(tmp_path):
    (tmp_path / "markers.py").write_text(
        "# TODO: ordinary follow-up\n# HACK: unsafe temporary bypass\n",
        encoding="utf-8",
    )
    (tmp_path / "test_markers.py").write_text("def test_markers(): pass\n", encoding="utf-8")
    settings = Settings(
        api_bearer_token=SecretStr("scan-token"),
        api_principal_id="owner-1",
        tool_root=str(tmp_path),
        state_dir=str(tmp_path / ".state"),
    )
    client = TestClient(create_app(settings))
    headers = {"Authorization": "Bearer scan-token"}

    limited = client.post(
        "/v1/development/scan/proposals?max_proposals=1", headers=headers,
    )
    assert limited.status_code == 200
    assert limited.json()["proposal_count"] == 1
    assert limited.json()["truncated"] is True
    assert limited.json()["execution_started"] is False

    complete = client.post(
        "/v1/development/scan/proposals?max_proposals=50", headers=headers,
    )
    assert complete.status_code == 200
    proposals = complete.json()["proposals"]
    assert len(proposals) == 2
    hack = next(item for item in proposals if "HACK" in item["title"])
    assert hack["risk"] == "high"
    assert hack["status"] == "proposed"
    assert hack["requires_approval"] is True



def test_scan_proposals_adds_heuristic_test_coverage_review(tmp_path):
    (tmp_path / "service.py").write_text("def serve(): pass\n", encoding="utf-8")
    settings = Settings(
        api_bearer_token=SecretStr("scan-token"),
        api_principal_id="owner-coverage",
        tool_root=str(tmp_path),
        state_dir=str(tmp_path / ".state"),
    )
    client = TestClient(create_app(settings))
    response = client.post(
        "/v1/development/scan/proposals",
        headers={"Authorization": "Bearer scan-token"},
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["scan"]["test_coverage_signal"] == "no_test_files_detected"
    assert payload["proposal_count"] == 1
    assert payload["proposals"][0]["title"] == "Assess automated test coverage"
    assert payload["proposals"][0]["status"] == "proposed"
    assert payload["proposals"][0]["requires_approval"] is True
    assert payload["execution_started"] is False
