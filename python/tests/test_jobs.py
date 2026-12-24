import asyncio

from sofia_runtime.jobs import SQLiteJobStore


def test_sqlite_jobs_claim_finish_and_owner_scoped_cancel(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "state" / "jobs.sqlite3"))
        job = await store.submit("run tests", principal_id="owner-1")
        claim = await store.claim(job["id"], worker_id="worker-a", lease_seconds=60)
        assert claim and claim["status"] == "running"
        assert await store.finish(job["id"], worker_id="worker-a", result={"ok": True})
        finished = await store.get(job["id"])
        assert finished["status"] == "completed"
        other = await store.submit("private", principal_id="owner-1")
        assert not await store.cancel(other["id"], principal_id="someone-else")
        assert await store.cancel(other["id"], principal_id="owner-1")
    asyncio.run(scenario())


def test_expired_job_lease_is_not_automatically_replayed(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("resume me", principal_id="owner")
        first = await store.claim(job["id"], worker_id="worker-a", lease_seconds=0.01)
        assert first
        await asyncio.sleep(0.03)
        second = await store.claim(job["id"], worker_id="worker-b", lease_seconds=60)
        assert second is None
        interrupted = await store.get(job["id"])
        assert interrupted["status"] == "failed"
        assert "automatic replay blocked" in interrupted["error"]
        assert not await store.finish(job["id"], worker_id="worker-a", result="stale")
    asyncio.run(scenario())



def test_running_job_cancel_is_cooperative_and_keeps_worker_lease(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("long action", principal_id="owner")
        claim = await store.claim(job["id"], worker_id="worker-a", lease_seconds=60)
        assert claim
        assert await store.cancel(job["id"], principal_id="owner")
        requested = await store.get(job["id"])
        assert requested["status"] == "running"
        assert requested["lease_owner"] == "worker-a"
        assert requested["cancel_requested_at"] is not None
        assert not await store.heartbeat(job["id"], worker_id="worker-a", lease_seconds=60)
        assert await store.finish(job["id"], worker_id="worker-a", result={"stopped": True})
        finished = await store.get(job["id"])
        assert finished["status"] == "cancelled"
        assert finished["result"] == {"stopped": True}
    asyncio.run(scenario())
