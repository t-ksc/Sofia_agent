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


def test_repository_analyze_creates_idempotent_owner_approved_proposals(tmp_path):
    (tmp_path / "planner.py").write_text(
        "# TODO: separate planning from execution\\n# HACK: temporary fallback\\n",
        encoding="utf-8",
    )
    settings = Settings(
        api_bearer_token=SecretStr("scan-token"),
        api_principal_id="owner-1",
        tool_root=str(tmp_path),
        state_dir=str(tmp_path / ".state"),
    )
    client = TestClient(create_app(settings))
    headers = {"Authorization": "Bearer scan-token"}

    assert client.post("/v1/development/analyze").status_code == 401
    first = client.post("/v1/development/analyze", headers=headers)
    assert first.status_code == 200
    payload = first.json()
    assert payload["proposal_count"] == 2
    assert payload["execution_started"] is False
    assert {item["status"] for item in payload["proposals"]} == {"proposed"}
    assert all(item["requires_approval"] is True for item in payload["proposals"])
    assert {item["risk"] for item in payload["proposals"]} == {"medium", "high"}

    second = client.post("/v1/development/analyze", headers=headers)
    assert second.status_code == 200
    assert [item["id"] for item in second.json()["proposals"]] == [
        item["id"] for item in payload["proposals"]
    ]
    tasks = client.get("/v1/development/tasks", headers=headers).json()["tasks"]
    assert len(tasks) == 2


def test_repository_analyze_respects_proposal_limit(tmp_path):
    (tmp_path / "markers.py").write_text(
        "# TODO: first\\n# FIXME: second\\n# HACK: third\\n", encoding="utf-8",
    )
    settings = Settings(
        api_bearer_token=SecretStr("scan-token"),
        api_principal_id="owner-1",
        tool_root=str(tmp_path),
        state_dir=str(tmp_path / ".state"),
    )
    client = TestClient(create_app(settings))
    response = client.post(
        "/v1/development/analyze?max_proposals=1",
        headers={"Authorization": "Bearer scan-token"},
    )
    assert response.status_code == 200
    assert response.json()["proposal_count"] == 1
    assert response.json()["truncated"] is True
