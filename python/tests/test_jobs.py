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


def test_expired_job_lease_is_failed_without_automatic_replay(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("resume me", principal_id="owner")
        first = await store.claim(job["id"], worker_id="worker-a", lease_seconds=0.01)
        assert first
        await asyncio.sleep(0.03)
        assert await store.claim(job["id"], worker_id="worker-b", lease_seconds=60) is None
        interrupted = await store.get(job["id"])
        assert interrupted["status"] == "failed"
        assert "outcome is uncertain" in interrupted["error"]
        assert "automatic replay blocked" in interrupted["error"]
        assert interrupted["lease_owner"] is None
        assert not await store.finish(job["id"], worker_id="worker-a", result="stale")
    asyncio.run(scenario())


def test_claim_rejects_invalid_lease_parameters(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("task", principal_id="owner")
        for worker_id, lease in [("", 10), ("worker", 0), ("worker", -1)]:
            try:
                await store.claim(job["id"], worker_id=worker_id, lease_seconds=lease)
            except ValueError:
                pass
            else:
                raise AssertionError("Expected invalid lease parameters to fail")
    asyncio.run(scenario())


def test_running_job_cancellation_is_requested_without_releasing_lease(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("long task", principal_id="owner")
        claim = await store.claim(job["id"], worker_id="worker-a", lease_seconds=60)
        assert claim
        assert await store.cancel(job["id"], principal_id="owner")
        requested = await store.get(job["id"])
        assert requested["status"] == "running"
        assert requested["lease_owner"] == "worker-a"
        assert requested["cancel_requested_at"] is not None
        assert await store.is_cancel_requested(job["id"], worker_id="worker-a")
        assert not await store.heartbeat(job["id"], worker_id="worker-a", lease_seconds=60)
        assert await store.finish(job["id"], worker_id="worker-a", result={"stopped": True})
        finished = await store.get(job["id"])
        assert finished["status"] == "cancelled"
        assert finished["result"] == {"stopped": True}
        assert not await store.is_cancel_requested(job["id"], worker_id="worker-a")
    asyncio.run(scenario())


def test_queued_job_cancellation_is_immediate_and_owner_scoped(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("queued task", principal_id="owner")
        assert not await store.cancel(job["id"], principal_id="other")
        assert await store.cancel(job["id"], principal_id="owner")
        cancelled = await store.get(job["id"])
        assert cancelled["status"] == "cancelled"
        assert await store.claim(job["id"], worker_id="worker-a") is None
    asyncio.run(scenario())


def test_interrupted_job_requires_explicit_owner_reconciliation_before_requeue(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("external action", principal_id="owner")
        assert await store.claim(job["id"], worker_id="worker-a", lease_seconds=0.01)
        await asyncio.sleep(0.03)
        assert await store.claim(job["id"], worker_id="worker-b") is None
        try:
            await store.requeue_after_reconciliation(
                job["id"], principal_id="owner", confirmed_no_side_effect=False,
                reconciliation_note="Checked external system; no action occurred",
            )
        except ValueError:
            pass
        else:
            raise AssertionError("Expected explicit confirmation")
        assert not await store.requeue_after_reconciliation(
            job["id"], principal_id="another-owner", confirmed_no_side_effect=True,
            reconciliation_note="Checked external system; no action occurred",
        )
        assert await store.requeue_after_reconciliation(
            job["id"], principal_id="owner", confirmed_no_side_effect=True,
            reconciliation_note="Checked external system; no action occurred",
        )
        queued = await store.get(job["id"])
        assert queued["status"] == "queued"
        assert queued["reconciled_by"] == "owner"
        assert queued["reconciled_at"] is not None
        assert queued["reconciliation_note"] == "Checked external system; no action occurred"
        assert await store.claim(job["id"], worker_id="worker-c")
    asyncio.run(scenario())


class _FakeBrainResult:
    def __init__(self, completed=True, summary="done"):
        self.completed = completed
        self.summary = summary


class _FakeBrain:
    def __init__(self):
        self.calls = []

    async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
        self.calls.append((task, principal_id, run_id, cancelled))
        return _FakeBrainResult()


def test_claim_next_atomically_claims_oldest_queued_job(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        first = await store.submit("first", principal_id="owner")
        second = await store.submit("second", principal_id="owner")
        claimed = await store.claim_next(worker_id="worker-a", lease_seconds=60)
        assert claimed and claimed["id"] == first["id"]
        assert claimed["status"] == "running"
        assert (await store.get(second["id"]))["status"] == "queued"
    asyncio.run(scenario())


def test_durable_worker_executes_brain_and_persists_result(tmp_path) -> None:
    from sofia_runtime.worker import DurableWorker

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        brain = _FakeBrain()
        job = await store.submit("build feature", principal_id="owner")
        worker = DurableWorker(store, brain, worker_id="worker-a", lease_seconds=3,
                               heartbeat_interval=0.5)
        outcome = await worker.run_once()
        persisted = await store.get(job["id"])
        assert outcome and outcome["state"] == "finished"
        assert persisted["status"] == "completed"
        assert brain.calls[0][0:3] == ("build feature", "owner", job["id"])
        assert brain.calls[0][3] is not None
        assert await worker.run_once() is None
    asyncio.run(scenario())


def test_durable_worker_marks_failed_brain_run_failed(tmp_path) -> None:
    from sofia_runtime.worker import DurableWorker

    class FailedBrain:
        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            return _FakeBrainResult(completed=False, summary="execution failed")

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("fail safely", principal_id="owner")
        worker = DurableWorker(store, FailedBrain(), worker_id="worker-a", lease_seconds=3,
                               heartbeat_interval=0.5)
        outcome = await worker.run_once()
        persisted = await store.get(job["id"])
        assert outcome and outcome["state"] == "finished"
        assert persisted["status"] == "failed"
        assert persisted["error"] == "execution failed"
    asyncio.run(scenario())


def test_durable_worker_propagates_owner_cancellation_to_brain(tmp_path) -> None:
    from sofia_runtime.worker import DurableWorker

    class WaitingBrain:
        def __init__(self):
            self.started = asyncio.Event()

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.started.set()
            await cancelled.wait()
            return _FakeBrainResult(completed=False, summary="Run cancelled")

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        brain = WaitingBrain()
        job = await store.submit("long running task", principal_id="owner")
        worker = DurableWorker(store, brain, worker_id="worker-a", lease_seconds=1,
                               heartbeat_interval=0.02)
        execution = asyncio.create_task(worker.run_once())
        await asyncio.wait_for(brain.started.wait(), timeout=1)
        assert await store.cancel(job["id"], principal_id="owner")
        outcome = await asyncio.wait_for(execution, timeout=1)
        persisted = await store.get(job["id"])
        assert outcome and outcome["state"] == "finished"
        assert persisted["status"] == "cancelled"
    asyncio.run(scenario())


def test_claim_next_marks_expired_running_jobs_failed_without_replay(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        expired = await store.submit("interrupted task", principal_id="owner")
        queued = await store.submit("new task", principal_id="owner")
        assert await store.claim(expired["id"], worker_id="worker-old", lease_seconds=0.01)
        await asyncio.sleep(0.03)
        claimed = await store.claim_next(worker_id="worker-new", lease_seconds=60)
        assert claimed and claimed["id"] == queued["id"]
        interrupted = await store.get(expired["id"])
        assert interrupted["status"] == "failed"
        assert "outcome is uncertain" in interrupted["error"]
        assert interrupted["lease_owner"] is None
    asyncio.run(scenario())

def test_get_owned_hides_jobs_from_other_principals(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("private task", principal_id="owner-a")

        owned = await store.get_owned(job["id"], principal_id="owner-a")
        assert owned["id"] == job["id"]
        assert owned["principal_id"] == "owner-a"

        try:
            await store.get_owned(job["id"], principal_id="owner-b")
        except KeyError:
            pass
        else:
            raise AssertionError("A different principal must not retrieve this job")

        try:
            await store.get_owned("missing-job", principal_id="owner-a")
        except KeyError:
            pass
        else:
            raise AssertionError("Missing jobs must remain indistinguishable from unowned jobs")
    asyncio.run(scenario())



def test_job_checkpoint_is_durable_owner_scoped_and_requires_live_lease(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("checkpoint work", principal_id="owner-a")
        assert await store.get_checkpoint(job["id"], principal_id="owner-a") is None
        assert not await store.save_checkpoint(
            job["id"], worker_id="worker-a",
            checkpoint={"completed_agents": [{"army_id": "root", "agent_id": "lead"}]},
        )
        assert await store.claim(job["id"], worker_id="worker-a", lease_seconds=60)
        checkpoint = {
            "version": 1,
            "plan_identity": [{"army_id": "root", "agent_id": "lead"}],
            "completed_agents": [{"army_id": "root", "agent_id": "lead"}],
            "reports": [{"army_id": "root", "agent_id": "lead", "summary": "done"}],
        }
        assert await store.save_checkpoint(
            job["id"], worker_id="worker-a", checkpoint=checkpoint,
        )
        assert await store.get_checkpoint(job["id"], principal_id="owner-a") == checkpoint
        assert await store.get_checkpoint(job["id"], principal_id="owner-b") is None
        try:
            await store.save_checkpoint(
                job["id"], worker_id="worker-a", checkpoint={"x": "z" * 300_000},
            )
        except ValueError as exc:
            assert "256 KB" in str(exc)
        else:
            raise AssertionError("oversized checkpoint must be rejected")
    asyncio.run(scenario())


def test_army_worker_skips_checkpointed_agents_and_continues_remaining_steps(tmp_path):
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class Brain:
        def __init__(self):
            self.calls = []
        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.calls.append(run_id)
            return {"completed": True, "summary": "review complete"}

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        definition = ArmyDefinition(
            id="root", name="Root", commander_agent_id="lead",
            agents=[
                ArmyAgent(id="lead", name="Lead", role="commander", objective="Coordinate"),
                ArmyAgent(id="analyst", name="Analyst", role="analyst", objective="Analyze"),
            ],
        )
        await armies.create("owner", definition)
        job = await jobs.submit(
            "continue army", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "root"},
        )
        assert await jobs.claim(job["id"], worker_id="worker", lease_seconds=60)
        checkpoint = {
            "version": 1,
            "plan_identity": [
                {"army_id": "root", "agent_id": "lead", "role": "commander",
                 "objective": "Coordinate", "depends_on_agent_ids": [],
                 "capability_labels": [], "model_profile": "default"},
                {"army_id": "root", "agent_id": "analyst", "role": "analyst",
                 "objective": "Analyze", "depends_on_agent_ids": [],
                 "capability_labels": [], "model_profile": "default"},
            ],
            "completed_agents": [{"army_id": "root", "agent_id": "lead"}],
            "reports": [{"army_id": "root", "agent_id": "lead", "summary": "lead done"}],
        }
        assert await jobs.save_checkpoint(job["id"], worker_id="worker", checkpoint=checkpoint)
        brain = Brain()
        worker = DurableWorker(jobs, brain, worker_id="worker", army_store=armies, lease_seconds=60)
        current = await jobs.get(job["id"])
        result = await worker._run_army(current, asyncio.Event())
        assert result["state"] == "completed"
        assert brain.calls[0] == f"{job['id']}:army:1"
        assert brain.calls[1] == f"{job['id']}:army:supervision"
    asyncio.run(scenario())



def test_failure_classification_and_bounded_safe_retry(tmp_path):
    from sofia_runtime.jobs import (
        MAX_AUTOMATIC_ATTEMPTS, SafeRetryableJobError, classify_job_failure,
    )
    assert classify_job_failure(SafeRetryableJobError("pre-dispatch")) == "retryable"
    assert classify_job_failure(TimeoutError("timed out")) == "timeout"
    assert classify_job_failure(PermissionError("denied")) == "permanent_failure"
    assert classify_job_failure(RuntimeError("unknown")) == "uncertain_side_effect"

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("safe retry", principal_id="owner")
        for attempt in range(1, MAX_AUTOMATIC_ATTEMPTS + 1):
            claim = await store.claim(job["id"], worker_id=f"worker-{attempt}", lease_seconds=60)
            if claim is None:
                import sqlite3, time
                with sqlite3.connect(store.database) as db:
                    db.execute("UPDATE sofia_jobs SET next_attempt_at=? WHERE id=?", (time.time()-1, job["id"]))
                claim = await store.claim(job["id"], worker_id=f"worker-{attempt}", lease_seconds=60)
            assert claim is not None and claim["attempt_count"] == attempt
            assert await store.finish(job["id"], worker_id=f"worker-{attempt}",
                error="known safe pre-dispatch error", failure_class="retryable")
        final = await store.get(job["id"])
        assert final["status"] == "failed"
        assert final["attempt_count"] == MAX_AUTOMATIC_ATTEMPTS
        assert final["failure_class"] == "retryable"
        assert final["next_attempt_at"] is None
    asyncio.run(scenario())


def test_timeout_and_uncertain_failures_never_auto_retry(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        for failure_class in ("timeout", "uncertain_side_effect", "permanent_failure"):
            job = await store.submit(failure_class, principal_id="owner")
            assert await store.claim(job["id"], worker_id="worker", lease_seconds=60)
            assert await store.finish(job["id"], worker_id="worker", error="failed", failure_class=failure_class)
            saved = await store.get(job["id"])
            assert saved["status"] == "failed"
            assert saved["next_attempt_at"] is None
            assert await store.claim(job["id"], worker_id="worker-2") is None
    asyncio.run(scenario())

def test_claim_next_persists_expired_lease_when_no_queued_jobs_exist(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("interrupted with empty queue", principal_id="owner")
        assert await store.claim(job["id"], worker_id="worker-old", lease_seconds=0.01)
        await asyncio.sleep(0.03)

        # No queued job exists, but expiry reconciliation must still commit.
        assert await store.claim_next(worker_id="worker-new", lease_seconds=1) is None
        interrupted = await store.get(job["id"])
        assert interrupted["status"] == "failed"
        assert interrupted["lease_owner"] is None
        assert "outcome is uncertain" in interrupted["error"]
        assert "automatic replay blocked" in interrupted["error"]

    asyncio.run(scenario())
