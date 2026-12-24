import asyncio
from dataclasses import dataclass

from fastapi.testclient import TestClient
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.events import SQLiteRunEventStore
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
        self.on_event = None

    async def run(self, task: str, *, principal_id: str):
        self.principal_id = principal_id
        if self.on_event:
            await self.on_event({"type": "brain.state", "run_id": "run-test", "state": "completed"})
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


def test_health_and_readiness_are_distinct():
    app = create_app(Settings())
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    response = client.get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "SOFIA_API_BEARER_TOKEN" in response.json()["missing"]


def test_run_requires_configured_bearer_token():
    app = create_app(settings(), brain=FakeBrain())
    client = TestClient(app)
    assert client.post("/v1/runs", json={"task": "hello"}).status_code == 401
    assert client.post("/v1/runs", headers={"Authorization": "Bearer wrong"},
                       json={"task": "hello"}).status_code == 401


def test_run_uses_injected_brain_and_configured_principal():
    brain = FakeBrain()
    app = create_app(settings(), gateway=object(), brain=brain)
    client = TestClient(app)
    response = client.post("/v1/runs", headers={"Authorization": "Bearer test-token"},
                           json={"task": "check runtime"})
    assert response.status_code == 200
    assert response.json()["summary"] == "check runtime"
    assert brain.principal_id == "test-owner"


def test_run_rejects_extra_request_fields():
    app = create_app(settings(), brain=FakeBrain())
    response = TestClient(app).post("/v1/runs", headers={"Authorization": "Bearer test-token"},
                                    json={"task": "hello", "principal_id": "attacker"})
    assert response.status_code == 422


def test_run_fails_closed_when_token_is_not_configured():
    app = create_app(Settings(), brain=FakeBrain())
    response = TestClient(app).post("/v1/runs", headers={"Authorization": "Bearer anything"},
                                    json={"task": "hello"})
    assert response.status_code == 503


def test_readiness_requires_explicit_tool_gateway_even_with_injected_brain():
    app = create_app(settings(), brain=FakeBrain())
    response = TestClient(app).get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "tool_gateway" in response.json()["missing"]


def test_run_fails_closed_without_gateway_even_if_brain_is_injected():
    app = create_app(settings(), brain=FakeBrain())
    response = TestClient(app).post("/v1/runs", headers={"Authorization": "Bearer test-token"},
                                    json={"task": "must not execute"})
    assert response.status_code == 503


def test_run_events_are_persisted_and_owner_scoped(tmp_path):
    store = SQLiteRunEventStore(str(tmp_path / "events.sqlite3"))
    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    import time
    with jobs._connect() as db:
        now = time.time()
        db.execute(
            "INSERT INTO sofia_jobs(id,status,task,principal_id,created_at,updated_at) VALUES(?,?,?,?,?,?)",
            ("run-test", "completed", "seed ownership", "test-owner", now, now),
        )
    brain = FakeBrain()
    app = create_app(settings(), gateway=object(), brain=brain, event_store=store, job_store=jobs)
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}
    response = client.post("/v1/runs", headers=headers, json={"task": "emit progress"})
    assert response.status_code == 200
    # The event route intentionally requires an owner-scoped durable job record.
    assert client.get("/v1/runs/run-test/events", headers=headers).status_code == 200
    assert client.get("/v1/runs/run-test/events").status_code == 401


def test_event_history_endpoint_requires_configured_store():
    app = create_app(settings(), gateway=object(), brain=FakeBrain())
    response = TestClient(app).get("/v1/runs/run-test/events",
                                   headers={"Authorization": "Bearer test-token"})
    assert response.status_code == 503



def test_durable_job_submit_status_and_owner_scoped_cancel(tmp_path):
    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    app = create_app(settings(), gateway=object(), brain=FakeBrain(), job_store=jobs)
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}
    submitted = client.post("/v1/jobs", headers=headers, json={"task": "background task"})
    assert submitted.status_code == 202
    run_id = submitted.json()["run_id"]
    status = client.get(f"/v1/jobs/{run_id}", headers=headers)
    assert status.status_code == 200
    assert status.json()["status"] == "queued"
    cancelled = client.post(f"/v1/jobs/{run_id}/cancel", headers=headers)
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "cancelled"
    assert cancelled.json()["cancelled"] is True
    assert cancelled.json()["cancel_requested"] is False
    assert client.get(f"/v1/jobs/{run_id}", headers={"Authorization": "Bearer wrong"}).status_code == 401



def test_running_job_cancel_reports_request_without_releasing_worker_lease(tmp_path):
    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    app = create_app(settings(), gateway=object(), brain=FakeBrain(), job_store=jobs)
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}
    submitted = client.post("/v1/jobs", headers=headers, json={"task": "long task"})
    run_id = submitted.json()["run_id"]
    claim = asyncio.run(jobs.claim(run_id, worker_id="worker-test", lease_seconds=60))
    assert claim is not None
    response = client.post(f"/v1/jobs/{run_id}/cancel", headers=headers)
    assert response.status_code == 200
    assert response.json()["status"] == "running"
    assert response.json()["cancelled"] is False
    assert response.json()["cancel_requested"] is True
    stored = asyncio.run(jobs.get(run_id))
    assert stored["lease_owner"] == "worker-test"



def test_job_list_returns_only_authenticated_principal_jobs(tmp_path):
    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    asyncio.run(jobs.submit("private to owner", principal_id="test-owner"))
    asyncio.run(jobs.submit("private to another", principal_id="other-owner"))
    app = create_app(settings(), gateway=object(), brain=FakeBrain(), job_store=jobs)
    response = TestClient(app).get("/v1/jobs", headers={"Authorization": "Bearer test-token"})
    assert response.status_code == 200
    assert len(response.json()["jobs"]) == 1
    listed = asyncio.run(jobs.get(response.json()["jobs"][0]["id"]))
    assert listed["principal_id"] == "test-owner"
