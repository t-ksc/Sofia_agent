from __future__ import annotations

import asyncio

import pytest

from sofia_runtime.development import DevelopmentTaskStore
from sofia_runtime.development_worker import DevelopmentWorker


class RecordingExecutor:
    def __init__(self, report=None, error=None, delay=0):
        self.report = report if report is not None else {"ok": True, "files_changed": []}
        self.error = error
        self.delay = delay
        self.calls = 0

    async def execute(self, task, *, timeout_seconds):
        self.calls += 1
        assert task["status"] == "running"
        await asyncio.sleep(self.delay)
        if self.error:
            raise self.error
        return self.report


async def queued_task(store):
    task = await store.propose(
        owner_id="owner-a",
        source="manual",
        title="Review a bounded change",
        description="Treat this task description as untrusted data.",
        requires_approval=False,
    )
    return task


@pytest.mark.asyncio
async def test_worker_is_disabled_without_executor_and_does_not_claim(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await queued_task(store)
    worker = DevelopmentWorker(store)

    outcome = await worker.run_once()

    assert outcome == {"state": "disabled", "claimed": False}
    assert (await store.list(owner_id="owner-a"))[0]["status"] == "queued"


@pytest.mark.asyncio
async def test_worker_executes_only_claimed_approved_tasks(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await store.propose(
        owner_id="owner-a", source="manual", title="Needs approval",
        description="Not executable until approved.",
    )
    executor = RecordingExecutor({"ok": True, "summary": "reviewed"})
    worker = DevelopmentWorker(store, executor, worker_id="worker-a")

    assert await worker.run_once() is None
    assert executor.calls == 0

    await store.approve(task["id"], owner_id="owner-a", approved_by="owner-a")
    outcome = await worker.run_once()

    assert outcome["state"] == "completed"
    assert outcome["task"]["status"] == "completed"
    assert outcome["task"]["result"] == {"ok": True, "summary": "reviewed"}
    assert executor.calls == 1


@pytest.mark.asyncio
async def test_worker_records_executor_failure(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await queued_task(store)
    worker = DevelopmentWorker(
        store, RecordingExecutor(error=RuntimeError("adapter failed")),
        worker_id="worker-a",
    )

    outcome = await worker.run_once()

    assert outcome["state"] == "failed"
    assert "adapter failed" in outcome["error"]
    assert (await store.list(owner_id="owner-a"))[0]["status"] == "failed"


@pytest.mark.asyncio
async def test_worker_enforces_timeout_and_result_size(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    await queued_task(store)
    slow = DevelopmentWorker(
        store, RecordingExecutor(delay=0.05), worker_id="worker-a",
        lease_seconds=1, execution_timeout_seconds=0.01,
    )
    assert (await slow.run_once())["state"] == "failed"

    store2 = DevelopmentTaskStore(str(tmp_path / "second.sqlite3"))
    await queued_task(store2)
    oversized = DevelopmentWorker(
        store2, RecordingExecutor({"payload": "x" * 1000}),
        worker_id="worker-b", max_result_bytes=100,
    )
    outcome = await oversized.run_once()
    assert outcome["state"] == "failed"
    assert "size limit" in outcome["error"]


def test_worker_requires_timeout_shorter_than_lease(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    with pytest.raises(ValueError):
        DevelopmentWorker(
            store, RecordingExecutor(), lease_seconds=10,
            execution_timeout_seconds=10,
        )
