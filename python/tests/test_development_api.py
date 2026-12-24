from fastapi.testclient import TestClient
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.development import DevelopmentTaskStore


def settings(**overrides):
    values = {
        "api_bearer_token": SecretStr("test-token"),
        "api_principal_id": "test-owner",
    }
    values.update(overrides)
    return Settings(**values)


def auth():
    return {"Authorization": "Bearer test-token"}


def test_development_proposal_is_owner_scoped_and_requires_approval(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), development_store=store))

    response = client.post(
        "/v1/development/proposals",
        headers=auth(),
        json={
            "source": "repository-audit",
            "title": "Repair failing module",
            "description": "Investigate and propose a minimal fix.",
            "risk": "medium",
            "idempotency_key": "audit-001",
        },
    )
    assert response.status_code == 201
    task = response.json()
    assert task["owner_id"] == "test-owner"
    assert task["status"] == "proposed"
    assert task["requires_approval"] is True
    assert client.get("/v1/development/tasks", headers=auth()).json()["tasks"] == [task]

    # Repeated signals with the same owner/key are idempotent.
    repeated = client.post(
        "/v1/development/proposals",
        headers=auth(),
        json={
            "source": "repository-audit",
            "title": "Repair failing module",
            "idempotency_key": "audit-001",
        },
    )
    assert repeated.status_code == 201
    assert repeated.json()["id"] == task["id"]

    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        development_store=store,
    ))
    assert other.get("/v1/development/tasks", headers=auth()).json()["tasks"] == []
    assert other.post(
        f"/v1/development/tasks/{task['id']}/approve", headers=auth(),
    ).status_code == 404


def test_development_api_authenticates_and_rejects_forged_owner_or_approval_bypass(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    payload = {"source": "manual", "title": "Review changes"}

    assert client.post("/v1/development/proposals", json=payload).status_code == 401
    forged_owner = {**payload, "owner_id": "attacker"}
    assert client.post(
        "/v1/development/proposals", headers=auth(), json=forged_owner,
    ).status_code == 422
    bypass = {**payload, "requires_approval": False}
    assert client.post(
        "/v1/development/proposals", headers=auth(), json=bypass,
    ).status_code == 422


def test_development_api_owner_can_approve_or_reject_once(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    proposed = client.post(
        "/v1/development/proposals", headers=auth(),
        json={"source": "scheduled-scan", "title": "Review dependency updates"},
    )
    task_id = proposed.json()["id"]

    approved = client.post(
        f"/v1/development/tasks/{task_id}/approve", headers=auth(),
    )
    assert approved.status_code == 200
    assert approved.json()["status"] == "queued"
    assert approved.json()["approved_by"] == "test-owner"
    assert client.post(
        f"/v1/development/tasks/{task_id}/approve", headers=auth(),
    ).status_code == 409
    assert client.post(
        f"/v1/development/tasks/{task_id}/reject", headers=auth(),
    ).status_code == 409

    rejected = client.post(
        "/v1/development/proposals", headers=auth(),
        json={"source": "manual", "title": "Do not run this"},
    )
    reject_response = client.post(
        f"/v1/development/tasks/{rejected.json()['id']}/reject", headers=auth(),
    )
    assert reject_response.status_code == 200
    assert reject_response.json()["status"] == "rejected"


def test_development_api_validates_payload_and_list_limit(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    invalid = client.post(
        "/v1/development/proposals", headers=auth(),
        json={"source": "manual", "title": "", "risk": "extreme"},
    )
    assert invalid.status_code == 422
    assert client.get(
        "/v1/development/tasks?limit=201", headers=auth(),
    ).status_code == 422


def test_patch_proposal_api_binds_exact_artifact_before_approval(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    proposed = client.post(
        "/v1/development/proposals",
        headers=auth(),
        json={"source": "manual", "title": "Prepare safe patch"},
    )
    task_id = proposed.json()["id"]
    artifact = {
        "edits": [{"operation": "create", "path": "src/new_module.py",
                   "content": "VALUE = 1\\n"}],
    }

    bound = client.post(
        f"/v1/development/tasks/{task_id}/patch-proposal",
        headers=auth(),
        json={"artifact": artifact},
    )
    assert bound.status_code == 201
    assert bound.json()["status"] == "awaiting_owner_approval"
    assert bound.json()["applied"] is False
    assert bound.json()["artifact"]["edits"][0]["path"] == "src/new_module.py"
    assert len(bound.json()["artifact_sha256"]) == 64

    approved = client.post(
        f"/v1/development/tasks/{task_id}/approve", headers=auth(),
    )
    assert approved.status_code == 200
    assert approved.json()["status"] == "queued"

    # Rebinding after approval is forbidden.
    assert client.post(
        f"/v1/development/tasks/{task_id}/patch-proposal",
        headers=auth(),
        json={"artifact": artifact},
    ).status_code == 409


def test_patch_proposal_api_rejects_invalid_artifact_and_foreign_owner(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    owner = TestClient(create_app(settings(state_dir=str(tmp_path)), development_store=store))
    task = owner.post(
        "/v1/development/proposals", headers=auth(),
        json={"source": "manual", "title": "Owner patch"},
    ).json()

    invalid = owner.post(
        f"/v1/development/tasks/{task['id']}/patch-proposal",
        headers=auth(),
        json={"artifact": {"edits": [
            {"operation": "create", "path": "../escape.py", "content": "x"},
        ]}},
    )
    assert invalid.status_code == 422

    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        development_store=store,
    ))
    foreign = other.post(
        f"/v1/development/tasks/{task['id']}/patch-proposal",
        headers=auth(),
        json={"artifact": {"edits": [
            {"operation": "create", "path": "safe.py", "content": "x"},
        ]}},
    )
    assert foreign.status_code == 404
