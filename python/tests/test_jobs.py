import asyncio

import pytest

from sofia_runtime.jobs import IdempotencyConflictError, SQLiteJobStore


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




def test_job_submission_is_idempotent_per_owner_and_rejects_key_reuse(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        first, duplicate = await asyncio.gather(
            store.submit(
                "run analysis", principal_id="owner-a",
                payload={"kind": "army_execution", "army_id": "army-a"},
                idempotency_key="request-123",
            ),
            store.submit(
                "run analysis", principal_id="owner-a",
                payload={"army_id": "army-a", "kind": "army_execution"},
                idempotency_key="request-123",
            ),
        )
        assert first["id"] == duplicate["id"]
        assert first["idempotency_key"] == "request-123"
        assert len(await store.list(principal_id="owner-a")) == 1

        with pytest.raises(IdempotencyConflictError):
            await store.submit(
                "different task", principal_id="owner-a",
                payload={"kind": "army_execution", "army_id": "army-a"},
                idempotency_key="request-123",
            )

        other_owner = await store.submit(
            "run analysis", principal_id="owner-b",
            payload={"kind": "army_execution", "army_id": "army-a"},
            idempotency_key="request-123",
        )
        assert other_owner["id"] != first["id"]
    asyncio.run(scenario())


def test_idempotency_key_validation(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        for key in ("", "   ", "x" * 129):
            with pytest.raises(ValueError, match="idempotency_key"):
                await store.submit("task", principal_id="owner", idempotency_key=key)
    asyncio.run(scenario())



def test_army_checkpoint_is_lease_fenced_bounded_and_owner_reconciled(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit(
            "execute army", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "army-a"},
        )
        assert await store.claim(job["id"], worker_id="worker-a", lease_seconds=0.02)
        assert await store.checkpoint_step_started(
            job["id"], worker_id="worker-a", army_id="army-a", step_id="army-a:lead",
        )
        assert await store.checkpoint_step_completed(
            job["id"], worker_id="worker-a", army_id="army-a",
            step_id="army-a:lead", summary="Lead finished", completed=True,
        )
        assert await store.checkpoint_step_started(
            job["id"], worker_id="worker-a", army_id="army-a", step_id="army-a:worker",
        )
        await asyncio.sleep(0.04)
        assert not await store.checkpoint_step_completed(
            job["id"], worker_id="worker-a", army_id="army-a",
            step_id="army-a:worker", summary="stale write", completed=True,
        )
        assert await store.claim_next(worker_id="worker-b", lease_seconds=30) is None
        assert not await store.requeue_after_reconciliation(
            job["id"], principal_id="other-owner", confirmed_no_side_effect=True,
            reconciliation_note="Reviewed interrupted step; safe to continue",
        )
        assert await store.requeue_after_reconciliation(
            job["id"], principal_id="owner", confirmed_no_side_effect=True,
            reconciliation_note="Reviewed interrupted step; safe to continue",
        )
        queued = await store.get_owned(job["id"], principal_id="owner")
        assert queued["checkpoint"]["completed"]["army-a:lead"] == {
            "summary": "Lead finished", "completed": True,
        }
        assert queued["checkpoint"]["in_progress"] == []
        assert queued["checkpoint"]["reconciliation_history"][-1] == {
            "principal_id": "owner",
            "at": queued["checkpoint"]["reconciliation_history"][-1]["at"],
            "confirmed_no_side_effect": True,
            "note": "Reviewed interrupted step; safe to continue",
        }
        assert not await store.checkpoint_step_completed(
            job["id"], worker_id="worker-a", army_id="army-a",
            step_id="army-a:never-started", summary="forged receipt", completed=True,
        )
        assert not await store.checkpoint_step_started(
            job["id"], worker_id="worker-a", army_id="army-a", step_id="stale",
        )
    asyncio.run(scenario())


def test_durable_worker_resumes_army_after_owner_reconciliation(tmp_path):
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class RecordingBrain:
        def __init__(self):
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.calls.append((task, principal_id, run_id))
            return _FakeBrainResult()

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        definition = ArmyDefinition(
            id="army-a", name="Army A", commander_agent_id="lead",
            agents=[
                ArmyAgent(id="lead", name="Lead", role="commander", objective="Plan"),
                ArmyAgent(id="worker", name="Worker", role="builder", objective="Build"),
            ],
        )
        await armies.create("owner", definition)
        job = await jobs.submit(
            "complete a task", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "army-a"},
        )
        assert await jobs.claim(job["id"], worker_id="worker-old", lease_seconds=0.02)
        assert await jobs.checkpoint_step_started(
            job["id"], worker_id="worker-old", army_id="army-a", step_id="army-a:lead",
        )
        assert await jobs.checkpoint_step_completed(
            job["id"], worker_id="worker-old", army_id="army-a",
            step_id="army-a:lead", summary="Plan prepared", completed=True,
        )
        assert await jobs.checkpoint_step_started(
            job["id"], worker_id="worker-old", army_id="army-a", step_id="army-a:worker",
        )
        await asyncio.sleep(0.04)
        assert await jobs.claim_next(worker_id="reaper", lease_seconds=30) is None
        assert await jobs.requeue_after_reconciliation(
            job["id"], principal_id="owner", confirmed_no_side_effect=True,
            reconciliation_note="Verified interrupted build did not change external state",
        )

        brain = RecordingBrain()
        worker = DurableWorker(
            jobs, brain, worker_id="worker-new", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
        )
        result = await worker.run_once()
        persisted = await jobs.get(job["id"])
        assert result and result["state"] == "finished"
        assert persisted["status"] == "completed"
        assert len(brain.calls) == 1
        assert ":army:1" in brain.calls[0][2]
        assert len(persisted["checkpoint"]["completed"]) == 2
    asyncio.run(scenario())


def test_checkpoint_execution_plan_is_lease_fenced_and_immutable(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit(
            "run team", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "army-a"},
        )
        roster = [{
            "step_id": "army-a:lead", "army_id": "army-a",
            "agent_id": "lead", "name": "Lead", "role": "commander",
        }]
        assert not await store.checkpoint_execution_plan(
            job["id"], worker_id="wrong-worker", army_id="army-a", planned_steps=roster,
        )
        assert await store.claim(job["id"], worker_id="worker-a", lease_seconds=30)
        assert await store.checkpoint_execution_plan(
            job["id"], worker_id="worker-a", army_id="army-a", planned_steps=roster,
        )
        assert await store.checkpoint_execution_plan(
            job["id"], worker_id="worker-a", army_id="army-a", planned_steps=roster,
        )
        with pytest.raises(ValueError, match="Execution plan changed"):
            await store.checkpoint_execution_plan(
                job["id"], worker_id="worker-a", army_id="army-a",
                planned_steps=roster + [{
                    "step_id": "army-a:extra", "army_id": "army-a",
                    "agent_id": "extra", "name": "Extra", "role": "analyst",
                }],
            )
    asyncio.run(scenario())

def test_army_scheduler_caps_each_owner_army_and_skips_blocked_queue_entries(tmp_path):
    import asyncio

    store = SQLiteJobStore(str(tmp_path / "scheduler.sqlite3"))

    async def scenario():
        first = await store.submit(
            "army a first", principal_id="owner-a",
            payload={"kind": "army_execution", "army_id": "army-a"},
        )
        blocked = await store.submit(
            "army a second", principal_id="owner-a",
            payload={"kind": "army_execution", "army_id": "army-a"},
        )
        other_army = await store.submit(
            "army b", principal_id="owner-a",
            payload={"kind": "army_execution", "army_id": "army-b"},
        )
        other_owner = await store.submit(
            "other owner same army", principal_id="owner-b",
            payload={"kind": "army_execution", "army_id": "army-a"},
        )

        claimed_first = await store.claim_next(
            worker_id="worker-1", max_running_per_army=1,
        )
        assert claimed_first["id"] == first["id"]

        # A blocked Army-A job must not starve a different Army or tenant.
        claimed_next = await store.claim_next(
            worker_id="worker-2", max_running_per_army=1,
        )
        assert claimed_next["id"] == other_army["id"]

        claimed_other_owner = await store.claim_next(
            worker_id="worker-3", max_running_per_army=1,
        )
        assert claimed_other_owner["id"] == other_owner["id"]

        # The second job for owner-a/army-a remains queued until capacity frees.
        assert await store.claim_next(
            worker_id="worker-4", max_running_per_army=1,
        ) is None
        assert (await store.get(blocked["id"]))["status"] == "queued"

    asyncio.run(scenario())

def test_army_scheduler_uses_snapshotted_concurrency_and_reserves_owner_budget(tmp_path):
    import asyncio

    store = SQLiteJobStore(str(tmp_path / "scheduler-budget.sqlite3"))

    async def scenario():
        first = await store.submit(
            "first allocation", principal_id="owner-a",
            payload={
                "kind": "army_execution", "army_id": "army-a",
                "scheduler_max_concurrency": 2, "scheduler_budget_units": 70,
            },
        )
        second = await store.submit(
            "second allocation", principal_id="owner-a",
            payload={
                "kind": "army_execution", "army_id": "army-a",
                "scheduler_max_concurrency": 2, "scheduler_budget_units": 40,
            },
        )
        other = await store.submit(
            "other army allocation", principal_id="owner-a",
            payload={
                "kind": "army_execution", "army_id": "army-b",
                "scheduler_max_concurrency": 4, "scheduler_budget_units": 40,
            },
        )

        claimed_first = await store.claim_next(
            worker_id="worker-1", max_running_per_army=4,
            max_reserved_budget_units=100,
        )
        assert claimed_first["id"] == first["id"]

        # Army-A has room by concurrency, but not enough remaining owner budget.
        # The scheduler must skip it and admit Army-B instead.
        claimed_other = await store.claim_next(
            worker_id="worker-2", max_running_per_army=4,
            max_reserved_budget_units=100,
        )
        assert claimed_other["id"] == other["id"]

        # Both allocations now consume 110 units, so the queued 40-unit Army-A
        # job cannot be admitted until one lease finishes.
        assert await store.claim_next(
            worker_id="worker-3", max_running_per_army=4,
            max_reserved_budget_units=100,
        ) is None
        assert (await store.get(second["id"]))["status"] == "queued"

    asyncio.run(scenario())

