from __future__ import annotations

import asyncio
import threading
import time

import pytest
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.development import DevelopmentTaskStore
from sofia_runtime.development_worker import DevelopmentWorker


@pytest.mark.asyncio
async def test_worker_only_processes_approved_tasks_and_persists_result(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await store.propose(
        owner_id="owner-a",
        source="repository-scan",
        title="Review a TODO",
        description="Inspect the marked code.",
    )
    handled = []

    async def handler(claimed, cancelled):
        handled.append(claimed["id"])
        return {"reviewed": True, "task_id": claimed["id"]}

    worker = DevelopmentWorker(store, handler, worker_id="dev-worker")
    assert await worker.run_once() is None
    assert handled == []

    await store.approve(task["id"], owner_id="owner-a", approved_by="owner-a")
    completed = await worker.run_once()

    assert completed is not None
    assert completed["status"] == "completed"
    assert completed["result"] == {"reviewed": True, "task_id": task["id"]}
    assert handled == [task["id"]]


@pytest.mark.asyncio
async def test_worker_persists_failure_without_leaking_secret_values(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await store.propose(
        owner_id="owner-a",
        source="manual",
        title="Run repository review",
        description="Review the repository.",
        requires_approval=False,
    )

    async def handler(claimed, cancelled):
        raise RuntimeError("provider failed API_KEY=do-not-leak")

    worker = DevelopmentWorker(store, handler, worker_id="dev-worker")
    failed = await worker.run_once()

    assert failed is not None
    assert failed["id"] == task["id"]
    assert failed["status"] == "failed"
    assert "do-not-leak" not in failed["error"]
    assert "API_KEY=[REDACTED]" in failed["error"]


@pytest.mark.asyncio
async def test_worker_renews_lease_during_long_running_handler(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    await store.propose(
        owner_id="owner-a",
        source="manual",
        title="Long-running review",
        description="Simulate a handler that takes longer than one lease.",
        requires_approval=False,
    )

    async def handler(claimed, cancelled):
        await asyncio.sleep(0.16)
        assert not cancelled.is_set()
        return {"completed_after_lease_interval": True}

    worker = DevelopmentWorker(
        store,
        handler,
        worker_id="dev-worker",
        lease_seconds=0.06,
        heartbeat_interval=0.015,
    )
    completed = await worker.run_once()

    assert completed is not None
    assert completed["status"] == "completed"
    assert completed["result"]["completed_after_lease_interval"] is True


def test_api_lifespan_starts_and_stops_injected_development_worker(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = store.propose_sync(
        owner_id="owner-a",
        source="manual",
        title="Lifespan worker test",
        description="Complete this approved task.",
        requires_approval=False,
    )
    started = threading.Event()

    async def handler(claimed, cancelled):
        started.set()
        return {"handled": True}

    worker = DevelopmentWorker(
        store, handler, worker_id="lifespan-worker", poll_interval=0.01,
    )
    settings = Settings(
        api_bearer_token=SecretStr("test-token"),
        api_principal_id="owner-a",
        state_dir=str(tmp_path),
    )
    app = create_app(settings, development_store=store, development_worker=worker)

    from fastapi.testclient import TestClient

    with TestClient(app):
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            records = store.list_sync(owner_id="owner-a")
            if records and records[0]["status"] == "completed":
                break
            time.sleep(0.01)
        assert started.is_set()
        assert records[0]["id"] == task["id"]
        assert records[0]["status"] == "completed"

    assert app.state.development_worker is worker


def test_api_rejects_development_worker_with_different_store(tmp_path):
    first = DevelopmentTaskStore(str(tmp_path / "first.sqlite3"))
    second = DevelopmentTaskStore(str(tmp_path / "second.sqlite3"))

    async def handler(claimed, cancelled):
        return {"ok": True}

    worker = DevelopmentWorker(second, handler)
    settings = Settings(
        api_bearer_token=SecretStr("test-token"),
        api_principal_id="owner-a",
        state_dir=str(tmp_path),
    )
    with pytest.raises(ValueError, match="same DevelopmentTaskStore"):
        create_app(settings, development_store=first, development_worker=worker)
