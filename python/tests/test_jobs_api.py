from dataclasses import dataclass

from fastapi.testclient import TestClient
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.events import SQLiteRunEventStore
from sofia_runtime.jobs import SQLiteJobStore


@dataclass
class Result:
    run_id: str
    state: str = "completed"
    completed: bool = True
    summary: str = "ok"
    observations: list | None = None
    verified: bool = False
    verification: dict | None = None


class Brain:
    on_event = None

    async def run(self, task, *, principal_id, run_id, cancelled):
        if self.on_event:
            await self.on_event({"type": "brain.state", "run_id": run_id, "state": "completed"})
        return Result(run_id=run_id, summary=task, observations=[])


def make_settings(principal="owner"):
    return Settings(
        api_bearer_token=SecretStr("token"),
        api_principal_id=principal,
        model_base_url="https://model.example.test/v1",
        model_api_key=SecretStr("model-key"),
        model_name="test-model",
    )


def test_job_api_is_authenticated_and_owner_scoped(tmp_path):
    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    events = SQLiteRunEventStore(str(tmp_path / "events.sqlite3"))
    app = create_app(make_settings(), gateway=object(), brain=Brain(),
                     job_store=jobs, event_store=events)
    client = TestClient(app)
    headers = {"Authorization": "Bearer token"}
    created = client.post("/v1/jobs", headers=headers, json={"task": "hello"})
    assert created.status_code == 202
    run_id = created.json()["run_id"]
    own = client.get(f"/v1/jobs/{run_id}", headers=headers)
    assert own.status_code == 200
    assert own.json()["id"] == run_id
    assert client.get(f"/v1/jobs/{run_id}").status_code == 401

    other_app = create_app(make_settings("another-owner"), gateway=object(),
                           brain=Brain(), job_store=jobs, event_store=events)
    other = TestClient(other_app)
    hidden = other.get(f"/v1/jobs/{run_id}", headers=headers)
    assert hidden.status_code == 404
    hidden_events = other.get(f"/v1/runs/{run_id}/events", headers=headers)
    assert hidden_events.status_code == 404


def test_job_api_fails_closed_without_job_store(tmp_path):
    app = create_app(make_settings(), gateway=object(), brain=Brain(),
                     event_store=SQLiteRunEventStore(str(tmp_path / "events.sqlite3")))
    response = TestClient(app).post(
        "/v1/jobs", headers={"Authorization": "Bearer token"}, json={"task": "hello"},
    )
    assert response.status_code == 503
