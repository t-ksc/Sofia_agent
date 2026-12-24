import asyncio
from dataclasses import dataclass

from sofia_runtime.jobs import SQLiteJobStore
from sofia_runtime.worker import BrainJobWorker


@dataclass
class FakeResult:
    run_id: str
    state: str
    completed: bool
    summary: str


class FakeBrain:
    def __init__(self):
        self.calls = []

    async def run(self, task, *, principal_id, run_id, cancelled):
        self.calls.append((task, principal_id, run_id))
        return FakeResult(run_id, "completed", True, "finished")


def test_worker_claims_and_finishes_queued_job(tmp_path):
    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        brain = FakeBrain()
        submitted = await jobs.submit("do useful work", principal_id="owner")
        worker = BrainJobWorker(jobs, brain, lease_seconds=6, poll_seconds=0.01)
        assert await worker.run_once()
        stored = await jobs.get(submitted["id"])
        assert stored["status"] == "completed"
        assert stored["result"]["summary"] == "finished"
        assert brain.calls == [("do useful work", "owner", submitted["id"])]
        assert not await worker.run_once()
    asyncio.run(scenario())


def test_worker_does_not_claim_another_workers_active_job(tmp_path):
    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        submitted = await jobs.submit("active", principal_id="owner")
        claim = await jobs.claim(submitted["id"], worker_id="other", lease_seconds=60)
        assert claim is not None
        worker = BrainJobWorker(jobs, FakeBrain(), lease_seconds=6)
        assert not await worker.run_once()
        assert (await jobs.get(submitted["id"]))["lease_owner"] == "other"
    asyncio.run(scenario())



def test_worker_observes_owner_cancellation_and_finishes_job_as_cancelled(tmp_path):
    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        submitted = await jobs.submit("wait for cancellation", principal_id="owner")

        class WaitingBrain:
            async def run(self, task, *, principal_id, run_id, cancelled):
                await asyncio.wait_for(cancelled.wait(), timeout=5)
                return FakeResult(run_id, "cancelled", False, "Run cancelled")

        worker = BrainJobWorker(jobs, WaitingBrain(), lease_seconds=3, poll_seconds=0.01)
        running = asyncio.create_task(worker.run_once())
        for _ in range(100):
            current = await jobs.get(submitted["id"])
            if current["status"] == "running":
                break
            await asyncio.sleep(0.01)
        assert current["status"] == "running"
        assert await jobs.cancel(submitted["id"], principal_id="owner")
        assert await asyncio.wait_for(running, timeout=4)
        finished = await jobs.get(submitted["id"])
        assert finished["status"] == "cancelled"
        assert finished["lease_owner"] is None
    asyncio.run(scenario())



def test_worker_polls_cancellation_without_waiting_for_lease_heartbeat(tmp_path):
    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        submitted = await jobs.submit("cancel promptly", principal_id="owner")

        class WaitingBrain:
            async def run(self, task, *, principal_id, run_id, cancelled):
                await asyncio.wait_for(cancelled.wait(), timeout=1.5)
                return FakeResult(run_id, "cancelled", False, "Run cancelled")

        worker = BrainJobWorker(jobs, WaitingBrain(), lease_seconds=9, poll_seconds=0.01)
        running = asyncio.create_task(worker.run_once())
        for _ in range(100):
            current = await jobs.get(submitted["id"])
            if current["status"] == "running":
                break
            await asyncio.sleep(0.01)
        assert await jobs.cancel(submitted["id"], principal_id="owner")
        assert await asyncio.wait_for(running, timeout=2)
        assert (await jobs.get(submitted["id"]))["status"] == "cancelled"
    asyncio.run(scenario())
