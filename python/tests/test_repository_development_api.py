from fastapi.testclient import TestClient
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings


def make_settings(root: str, state_dir: str, principal: str = "owner-one"):
    return Settings(
        api_bearer_token=SecretStr("test-token"),
        api_principal_id=principal,
        tool_root=root,
        state_dir=state_dir,
    )


def headers():
    return {"Authorization": "Bearer test-token"}


def test_repository_scan_requires_auth_and_configured_root(tmp_path):
    no_root = TestClient(create_app(make_settings("", str(tmp_path))))
    assert no_root.post("/v1/development/scan").status_code == 401
    assert no_root.post(
        "/v1/development/scan", headers=headers(),
    ).status_code == 503

    root = tmp_path / "repo"
    root.mkdir()
    (root / "module.py").write_text("# TODO: add regression test\n", encoding="utf-8")
    client = TestClient(create_app(make_settings(str(root), str(tmp_path / "state"))))
    response = client.post("/v1/development/scan", headers=headers())
    assert response.status_code == 200
    body = response.json()
    assert body["scanned_files"] == 1
    assert body["findings"][0]["kind"] == "TODO"
    assert body["read_only"] is True
    assert body["executed_code"] is False


def test_repository_analysis_creates_owner_approved_idempotent_proposals(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    (root / "src").mkdir()
    (root / "src" / "worker.py").write_text(
        "# FIXME: recover expired worker leases\n", encoding="utf-8",
    )
    (root / "test_worker.py").write_text("def test_worker(): pass\n", encoding="utf-8")
    (root / "README.md").write_text("# Sofia\n", encoding="utf-8")

    app = create_app(make_settings(str(root), str(tmp_path / "state")))
    client = TestClient(app)
    first = client.post("/v1/development/analyze", headers=headers())
    assert first.status_code == 200
    body = first.json()
    assert body["scanned_files"] == 3
    assert body["test_files"] == 1
    assert body["test_coverage_signal"] == "tests_present"
    assert body["finding_count"] == 1
    assert body["proposal_count"] == 1
    assert body["execution_started"] is False
    proposal = body["proposals"][0]
    assert proposal["owner_id"] == "owner-one"
    assert proposal["source"] == "repository-intelligence"
    assert proposal["status"] == "proposed"
    assert proposal["requires_approval"] is True

    second = client.post("/v1/development/analyze", headers=headers())
    assert second.status_code == 200
    assert second.json()["proposals"][0]["id"] == proposal["id"]
    assert len(client.get("/v1/development/tasks", headers=headers()).json()["tasks"]) == 1


def test_repository_analysis_is_owner_scoped_and_limits_proposals(tmp_path):
    root = tmp_path / "repo"
    root.mkdir()
    for index in range(3):
        (root / f"task_{index}.py").write_text(
            f"# TODO: handle item {index}\n", encoding="utf-8",
        )

    owner = TestClient(create_app(make_settings(str(root), str(tmp_path / "state"))))
    response = owner.post(
        "/v1/development/analyze?max_proposals=2", headers=headers(),
    )
    assert response.status_code == 200
    assert response.json()["proposal_count"] == 2
    assert response.json()["truncated"] is True

    other = TestClient(create_app(make_settings(
        str(root), str(tmp_path / "other-state"), principal="owner-two",
    )))
    assert other.get("/v1/development/tasks", headers=headers()).json()["tasks"] == []
    assert other.post("/v1/development/analyze", headers=headers()).status_code == 200
    assert len(other.get("/v1/development/tasks", headers=headers()).json()["tasks"]) == 4
    assert len(owner.get("/v1/development/tasks", headers=headers()).json()["tasks"]) == 2
