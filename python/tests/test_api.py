from dataclasses import dataclass

from fastapi.testclient import TestClient
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.jobs import SQLiteJobStore


@dataclass
class FakeResult:
    run_id: str = "run-test"
    state: str = "completed"
    completed: bool = True
    summary: str = "done"
    observations: list = None

    def __post_init__(self):
        if self.observations is None:
            self.observations = []


class FakeBrain:
    def __init__(self):
        self.principal_id = None

    async def run(self, task: str, *, principal_id: str):
        self.principal_id = principal_id
        return FakeResult(summary=task)


def settings(**overrides):
    values = {
        "api_bearer_token": SecretStr("test-token"),
        "api_principal_id": "test-owner",
        "model_base_url": "https://model.example.test/v1",
        "model_api_key": SecretStr("model-secret"),
        "model_name": "test-model",
    }
    values.update(overrides)
    return Settings(**values)


def auth():
    return {"Authorization": "Bearer test-token"}


def test_health_and_readiness_are_distinct(tmp_path):
    app = create_app(Settings(state_dir=str(tmp_path)))
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    response = client.get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "SOFIA_API_BEARER_TOKEN" in response.json()["missing"]


def test_run_requires_configured_bearer_token(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    client = TestClient(app)
    assert client.post("/v1/runs", json={"task": "hello"}).status_code == 401
    assert client.post(
        "/v1/runs", headers={"Authorization": "Bearer wrong"},
        json={"task": "hello"},
    ).status_code == 401


def test_run_uses_injected_brain_and_configured_principal(tmp_path):
    brain = FakeBrain()
    app = create_app(settings(state_dir=str(tmp_path)), gateway=object(), brain=brain)
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers=auth(), json={"task": "check runtime"},
    )
    assert response.status_code == 200
    assert response.json()["summary"] == "check runtime"
    assert brain.principal_id == "test-owner"


def test_run_rejects_extra_request_fields(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers=auth(),
        json={"task": "hello", "principal_id": "attacker"},
    )
    assert response.status_code == 422


def test_run_fails_closed_when_token_is_not_configured(tmp_path):
    app = create_app(Settings(state_dir=str(tmp_path)), brain=FakeBrain())
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers={"Authorization": "Bearer anything"},
        json={"task": "hello"},
    )
    assert response.status_code == 503


def test_readiness_requires_explicit_tool_gateway_even_with_injected_brain(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    response = TestClient(app).get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "tool_gateway" in response.json()["missing"]


def test_run_fails_closed_without_gateway_even_if_brain_is_injected(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    response = TestClient(app).post(
        "/v1/runs", headers=auth(), json={"task": "must not execute"},
    )
    assert response.status_code == 503


def test_durable_job_api_submit_list_get_and_owner_isolation(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), job_store=store))
    submitted = client.post("/v1/jobs", headers=auth(), json={"task": "run an audit"})
    assert submitted.status_code == 202
    job = submitted.json()
    assert job["status"] == "queued"
    assert job["principal_id"] == "test-owner"

    listed = client.get("/v1/jobs", headers=auth())
    assert listed.status_code == 200
    assert [item["id"] for item in listed.json()["jobs"]] == [job["id"]]
    assert client.get(f"/v1/jobs/{job['id']}", headers=auth()).json()["task"] == "run an audit"

    other_client = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        job_store=store,
    ))
    assert other_client.get(f"/v1/jobs/{job['id']}", headers=auth()).status_code == 404
    assert other_client.get("/v1/jobs", headers=auth()).json()["jobs"] == []


def test_durable_job_api_requires_auth_and_rejects_extra_fields(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    assert client.post("/v1/jobs", json={"task": "secret"}).status_code == 401
    assert client.post(
        "/v1/jobs", headers=auth(),
        json={"task": "secret", "principal_id": "attacker"},
    ).status_code == 422


def test_durable_job_api_owner_can_cancel_and_cannot_cancel_terminal_job(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), job_store=store))
    submitted = client.post("/v1/jobs", headers=auth(), json={"task": "cancel me"})
    job_id = submitted.json()["id"]
    cancelled = client.delete(f"/v1/jobs/{job_id}", headers=auth())
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "cancelled"
    assert client.delete(f"/v1/jobs/{job_id}", headers=auth()).status_code == 409


def test_injected_durable_worker_starts_and_stops_with_api_lifespan(tmp_path):
    import asyncio

    class FakeWorker:
        def __init__(self, store):
            self.store = store
            self.started = False

        async def serve(self, *, poll_interval, stop):
            self.started = True
            await stop.wait()

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    worker = FakeWorker(store)
    app = create_app(settings(state_dir=str(tmp_path)), job_store=store, worker=worker)
    with TestClient(app):
        assert worker.started is True
        assert app.state.worker is worker
    assert app.state.worker is worker


def test_api_rejects_worker_with_different_job_store(tmp_path):
    first = SQLiteJobStore(str(tmp_path / "first.sqlite3"))
    second = SQLiteJobStore(str(tmp_path / "second.sqlite3"))

    class FakeWorker:
        store = second

    try:
        create_app(settings(state_dir=str(tmp_path)), job_store=first, worker=FakeWorker())
    except ValueError as exc:
        assert "same SQLiteJobStore" in str(exc)
    else:
        raise AssertionError("API and worker must share the same job store")
