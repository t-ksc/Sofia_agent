import asyncio

from sofia_runtime.jobs import SQLiteJobStore


def test_claim_next_quarantines_expired_running_jobs_without_replay(tmp_path):
    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        first = await jobs.submit("possibly performed side effect", principal_id="owner")
        assert await jobs.claim(first["id"], worker_id="worker-a", lease_seconds=0.01)
        await asyncio.sleep(0.03)
        assert await jobs.claim_next(worker_id="worker-b", lease_seconds=30) is None
        stale = await jobs.get(first["id"])
        assert stale["status"] == "failed"
        assert "outcome is uncertain" in stale["error"]
        assert "automatic replay blocked" in stale["error"]
        assert stale["lease_owner"] is None
    asyncio.run(scenario())
