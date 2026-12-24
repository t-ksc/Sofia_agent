from dataclasses import dataclass
from types import SimpleNamespace

from fastapi.testclient import TestClient

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.events import SQLiteRunEventStore


@dataclass
class FakeResult:
    run_id: str
    state: str
    completed: bool
    summary: str


class FakeBrain:
    on_event = None

    async def run(self, task, *, principal_id):
        assert principal_id == "private-owner"
        await self.on_event({
            "type": "brain.state", "run_id": "run-private",
            "state": "planning", "principal_id": "spoofed-owner",
        })
        return FakeResult("run-private", "completed", True, task)


def test_run_events_are_persisted_and_require_auth(tmp_path):
    settings = Settings(
        state_dir=str(tmp_path),
        api_bearer_token="test-token",
        api_principal_id="private-owner",
    )
    app = create_app(
        settings, gateway=SimpleNamespace(), brain=FakeBrain(),
        event_store=SQLiteRunEventStore(str(tmp_path / "events.sqlite3")),
    )
    client = TestClient(app)

    assert client.get("/v1/runs/run-private/events").status_code == 401
    response = client.post(
        "/v1/runs", headers={"Authorization": "Bearer test-token"},
        json={"task": "do the task"},
    )
    assert response.status_code == 200
    assert response.json()["run_id"] == "run-private"

    events = client.get(
        "/v1/runs/run-private/events",
        headers={"Authorization": "Bearer test-token"},
    )
    assert events.status_code == 200
    rows = events.json()["events"]
    assert len(rows) == 1
    assert rows[0]["event"]["state"] == "planning"
    # Event payload identity is data only; storage ownership comes from auth config.
    assert rows[0]["event"]["principal_id"] == "spoofed-owner"


def test_run_events_are_scoped_to_configured_owner(tmp_path):
    store = SQLiteRunEventStore(str(tmp_path / "events.sqlite3"))
    import asyncio
    asyncio.run(store.append("run-1", principal_id="another-owner", event={"state": "secret"}))
    app = create_app(
        Settings(
            state_dir=str(tmp_path), api_bearer_token="test-token",
            api_principal_id="private-owner",
        ),
        event_store=store,
    )
    client = TestClient(app)
    response = client.get(
        "/v1/runs/run-1/events",
        headers={"Authorization": "Bearer test-token"},
    )
    assert response.status_code == 200
    assert response.json()["events"] == []

def test_run_events_lazily_create_store_and_persist_brain_events(tmp_path):
    settings = Settings(
        state_dir=str(tmp_path),
        api_bearer_token="test-token",
        api_principal_id="private-owner",
    )
    app = create_app(settings, gateway=SimpleNamespace(), brain=FakeBrain())
    client = TestClient(app)

    response = client.post(
        "/v1/runs", headers={"Authorization": "Bearer test-token"},
        json={"task": "persist through the default store"},
    )
    assert response.status_code == 200
    assert app.state.run_events is not None

    events = client.get(
        "/v1/runs/run-private/events",
        headers={"Authorization": "Bearer test-token"},
    )
    assert events.status_code == 200
    assert [row["event"]["state"] for row in events.json()["events"]] == ["planning"]

