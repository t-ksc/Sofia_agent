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
