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

    async def run(self, task, *, principal_id=None, capability_scope="default", run_id=None, cancelled=None):
        self.calls.append((task, principal_id, capability_scope, run_id, cancelled))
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
        assert brain.calls[0][0:4] == ("build feature", "owner", "default", job["id"])
        assert brain.calls[0][4] is not None
        assert await worker.run_once() is None
    asyncio.run(scenario())


def test_durable_worker_marks_failed_brain_run_failed(tmp_path) -> None:
    from sofia_runtime.worker import DurableWorker

    class FailedBrain:
        async def run(self, task, *, principal_id=None, capability_scope="default", run_id=None, cancelled=None):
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

        async def run(self, task, *, principal_id=None, capability_scope="default", run_id=None, cancelled=None):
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



def test_submit_many_is_atomic_and_preserves_job_ownership(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        try:
            await store.submit_many([
                {"task": "valid", "principal_id": "owner", "payload": {"agent_principal_id": "agent-a"}},
                {"task": "   ", "principal_id": "owner", "payload": {}},
            ])
        except ValueError:
            pass
        else:
            raise AssertionError("Expected invalid batch to fail")
        assert await store.list(principal_id="owner") == []

        records = await store.submit_many([
            {"task": "agent work", "principal_id": "owner",
             "execution_principal_id": "agent-a", "capability_scope": "repo-a",
             "payload": {}},
        ])
        assert len(records) == 1
        assert records[0]["principal_id"] == "owner"
        assert records[0]["execution_principal_id"] == "agent-a"
        assert records[0]["capability_scope"] == "repo-a"
    asyncio.run(scenario())


def test_durable_worker_uses_trusted_agent_identity_and_scope(tmp_path) -> None:
    from sofia_runtime.worker import DurableWorker

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        brain = _FakeBrain()
        records = await store.submit_many([{
            "task": "agent scoped task",
            "principal_id": "owner",
            "execution_principal_id": "researcher",
            "capability_scope": "repo-a",
            "payload": {"agent_principal_id": "attacker", "capability_scope": "other-scope"},
        }])
        worker = DurableWorker(store, brain, worker_id="worker-a", lease_seconds=3,
                               heartbeat_interval=0.5)
        outcome = await worker.run_once()
        assert outcome and outcome["state"] == "finished"
        assert brain.calls[0][0:4] == (
            "agent scoped task", "researcher", "repo-a", records[0]["id"],
        )
        persisted = await store.get(records[0]["id"])
        assert persisted["principal_id"] == "owner"
    asyncio.run(scenario())


def test_list_team_returns_all_and_only_owner_scoped_team_jobs(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        await store.submit_many([
            {"task": "first", "principal_id": "owner", "payload": {"team_id": "team-a", "agent_id": "a"}},
            {"task": "second", "principal_id": "owner", "payload": {"team_id": "team-a", "agent_id": "b"}},
            {"task": "other", "principal_id": "owner", "payload": {"team_id": "team-b", "agent_id": "c"}},
            {"task": "private", "principal_id": "other", "payload": {"team_id": "team-a", "agent_id": "x"}},
        ])
        jobs = await store.list_team(principal_id="owner", team_id="team-a")
        assert len(jobs) == 2
        assert {item["task"] for item in jobs} == {"first", "second"}
    asyncio.run(scenario())



def test_dependency_scheduler_runs_independent_jobs_and_waits_for_prerequisites(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        jobs = await store.submit_many([
            {"task": "research", "principal_id": "owner", "task_key": "research"},
            {"task": "independent", "principal_id": "owner", "task_key": "independent"},
            {"task": "build", "principal_id": "owner", "task_key": "build",
             "depends_on": ["research"]},
            {"task": "release", "principal_id": "owner", "task_key": "release",
             "depends_on": ["build"]},
        ])
        by_task = {job["task"]: job for job in jobs}
        first = await store.claim_next(worker_id="worker-a", lease_seconds=60)
        second = await store.claim_next(worker_id="worker-b", lease_seconds=60)
        assert {first["task"], second["task"]} == {"research", "independent"}
        assert await store.claim_next(worker_id="worker-c", lease_seconds=60) is None
        first_worker = "worker-a" if first["task"] == "research" else "worker-b"
        second_worker = "worker-b" if second["task"] == "independent" else "worker-a"
        assert await store.finish(first["id"], worker_id=first_worker, result={"ok": True})
        assert await store.finish(second["id"], worker_id=second_worker, result={"ok": True})
        build = await store.claim_next(worker_id="worker-c", lease_seconds=60)
        assert build["task"] == "build"
        assert await store.finish(build["id"], worker_id="worker-c", result={"ok": True})
        release = await store.claim_next(worker_id="worker-d", lease_seconds=60)
        assert release["task"] == "release"
        assert by_task["release"]["id"] == release["id"]
    asyncio.run(scenario())


def test_dependency_failure_blocks_descendants_without_running_them(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        jobs = await store.submit_many([
            {"task": "compile", "principal_id": "owner", "task_key": "compile"},
            {"task": "test", "principal_id": "owner", "task_key": "test",
             "depends_on": ["compile"]},
            {"task": "deploy", "principal_id": "owner", "task_key": "deploy",
             "depends_on": ["test"]},
        ])
        failed = await store.claim_next(worker_id="worker", lease_seconds=60)
        assert failed["task"] == "compile"
        assert await store.finish(failed["id"], worker_id="worker", error="compile failed")
        assert await store.claim_next(worker_id="worker", lease_seconds=60) is None
        records = [await store.get(job["id"]) for job in jobs]
        assert [item["status"] for item in records] == ["failed", "failed", "failed"]
        assert all("Dependency failed" in item["error"] for item in records[1:])
    asyncio.run(scenario())


def test_dependency_store_rejects_unknown_and_cyclic_task_keys(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        for jobs in (
            [{"task": "a", "principal_id": "owner", "task_key": "a", "depends_on": ["missing"]}],
            [
                {"task": "a", "principal_id": "owner", "task_key": "a", "depends_on": ["b"]},
                {"task": "b", "principal_id": "owner", "task_key": "b", "depends_on": ["a"]},
            ],
        ):
            try:
                await store.submit_many(jobs)
            except ValueError:
                pass
            else:
                raise AssertionError("Expected invalid dependency graph to fail")
        assert await store.list(principal_id="owner") == []
    asyncio.run(scenario())



def test_retry_requires_explicit_safety_and_uses_bounded_backoff(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        try:
            await store.submit("unsafe", principal_id="owner", max_attempts=3)
        except ValueError:
            pass
        else:
            raise AssertionError("Unsafe automatic retries must be rejected")

        job = await store.submit(
            "idempotent task", principal_id="owner",
            retry_safe=True, max_attempts=2,
        )
        first = await store.claim_next(worker_id="worker-a", lease_seconds=60)
        assert first["id"] == job["id"]
        assert first["attempt_count"] == 1
        assert await store.finish(
            job["id"], worker_id="worker-a", error="temporary failure", retryable=True,
        )
        queued = await store.get(job["id"])
        assert queued["status"] == "queued"
        assert queued["attempt_count"] == 1
        assert queued["next_attempt_at"] is not None
        assert await store.claim_next(worker_id="worker-b", lease_seconds=60) is None

        def release_backoff():
            with store._connect() as db:
                db.execute("UPDATE sofia_jobs SET next_attempt_at=0 WHERE id=?", (job["id"],))
        await asyncio.to_thread(release_backoff)
        second = await store.claim_next(worker_id="worker-b", lease_seconds=60)
        assert second["attempt_count"] == 2
        assert await store.finish(
            job["id"], worker_id="worker-b", error="still failing", retryable=True,
        )
        terminal = await store.get(job["id"])
        assert terminal["status"] == "failed"
        assert terminal["attempt_count"] == 2
        assert terminal["next_attempt_at"] is None
    asyncio.run(scenario())


def test_job_timeout_policy_is_validated_and_persisted(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        for invalid in (0, 0.01, 86401, True):
            try:
                await store.submit("invalid timeout", timeout_seconds=invalid)
            except ValueError:
                pass
            else:
                raise AssertionError("Invalid timeout must be rejected")
        job = await store.submit("bounded task", timeout_seconds=12.5)
        assert job["timeout_seconds"] == 12.5
    asyncio.run(scenario())



def test_durable_worker_enforces_job_timeout_without_unsafe_retry(tmp_path):
    from sofia_runtime.worker import DurableWorker

    class HangingBrain:
        async def run(self, task, *, principal_id=None, capability_scope="default", run_id=None, cancelled=None):
            await asyncio.sleep(5)
            return _FakeBrainResult()

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit(
            "bounded execution", principal_id="owner", timeout_seconds=0.1,
        )
        worker = DurableWorker(
            store, HangingBrain(), worker_id="worker-timeout",
            lease_seconds=2, heartbeat_interval=0.2,
        )
        outcome = await worker.run_once()
        persisted = await store.get(job["id"])
        assert outcome and outcome["state"] == "failed"
        assert persisted["status"] == "failed"
        assert "TimeoutError" in persisted["error"]
        assert persisted["attempt_count"] == 1
    asyncio.run(scenario())



def test_worker_reports_retry_scheduled_then_completes_safe_job(tmp_path):
    from sofia_runtime.worker import DurableWorker

    class FlakyBrain:
        def __init__(self):
            self.calls = 0

        async def run(self, task, *, principal_id=None, capability_scope="default", run_id=None, cancelled=None):
            self.calls += 1
            return _FakeBrainResult(
                completed=self.calls > 1,
                summary="temporary failure" if self.calls == 1 else "done",
            )

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit(
            "idempotent operation", principal_id="owner",
            retry_safe=True, max_attempts=2,
        )
        brain = FlakyBrain()
        worker = DurableWorker(
            store, brain, worker_id="worker-retry",
            lease_seconds=3, heartbeat_interval=0.5,
        )
        first = await worker.run_once()
        assert first and first["state"] == "retry_scheduled"
        assert (await store.get(job["id"]))["status"] == "queued"
        assert await worker.run_once() is None

        def release_backoff():
            with store._connect() as db:
                db.execute("UPDATE sofia_jobs SET next_attempt_at=0 WHERE id=?", (job["id"],))
        await asyncio.to_thread(release_backoff)
        second = await worker.run_once()
        assert second and second["state"] == "finished"
        final = await store.get(job["id"])
        assert final["status"] == "completed"
        assert final["attempt_count"] == 2
        assert brain.calls == 2
    asyncio.run(scenario())


def test_priority_scheduler_claims_highest_priority_first_and_keeps_fifo_ties(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        low = await store.submit("low", principal_id="owner", priority=-10)
        normal_a = await store.submit("normal-a", principal_id="owner", priority=0)
        normal_b = await store.submit("normal-b", principal_id="owner", priority=0)
        high = await store.submit("high", principal_id="owner", priority=90)
        claimed = [await store.claim_next(worker_id=f"worker-{i}", lease_seconds=60) for i in range(4)]
        assert [item["id"] for item in claimed] == [high["id"], normal_a["id"], normal_b["id"], low["id"]]
    asyncio.run(scenario())


def test_priority_is_bounded_and_persisted_for_atomic_team_submission(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        for invalid in (-101, 101, True, 1.5):
            try:
                await store.submit("invalid", priority=invalid)
            except ValueError:
                pass
            else:
                raise AssertionError("Out-of-range priority must be rejected")
        records = await store.submit_many([
            {"task": "urgent", "principal_id": "owner", "task_key": "urgent", "priority": 75},
            {"task": "normal", "principal_id": "owner", "task_key": "normal"},
        ])
        assert records[0]["priority"] == 75
        assert records[1]["priority"] == 0
    asyncio.run(scenario())


def test_worker_resource_labels_gate_claims_without_blocking_other_workers(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        gpu = await store.submit("gpu task", principal_id="owner", priority=100,
                                 required_labels=("gpu", "cuda"))
        cpu = await store.submit("cpu task", principal_id="owner", priority=10)
        assert (await store.claim_next(worker_id="cpu-worker"))["id"] == cpu["id"]
        assert await store.claim_next(worker_id="cpu-worker") is None
        assert (await store.get(gpu["id"]))["status"] == "queued"
        claimed = await store.claim_next(worker_id="gpu-worker", worker_labels=("gpu", "cuda", "linux"))
        assert claimed["id"] == gpu["id"]
    asyncio.run(scenario())


def test_resource_labels_are_validated_and_persisted_in_batch(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        try:
            await store.submit("bad labels", required_labels=("gpu", "",))
        except ValueError:
            pass
        else:
            raise AssertionError("Empty resource labels must be rejected")
        jobs = await store.submit_many([
            {"task": "needs accelerator", "principal_id": "owner",
             "required_labels": ("cuda", "gpu"), "priority": 20},
        ])
        assert jobs[0]["required_labels_json"] == '["cuda", "gpu"]'
        assert jobs[0]["priority"] == 20
    asyncio.run(scenario())


def test_explicit_claim_cannot_bypass_resource_label_matching(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("gpu work", required_labels=("gpu",))
        assert await store.claim(job["id"], worker_id="cpu-worker") is None
        assert (await store.get(job["id"]))["status"] == "queued"
        claimed = await store.claim(job["id"], worker_id="gpu-worker", worker_labels=("gpu",))
        assert claimed and claimed["status"] == "running"
    asyncio.run(scenario())



def test_active_loads_counts_queued_and_running_by_execution_principal(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        await store.submit_many([
            {"task": "one", "principal_id": "owner", "execution_principal_id": "agent-a"},
            {"task": "two", "principal_id": "owner", "execution_principal_id": "agent-a"},
            {"task": "three", "principal_id": "owner", "execution_principal_id": "agent-b"},
            {"task": "other owner", "principal_id": "other", "execution_principal_id": "agent-a"},
        ])
        jobs = await store.list(principal_id="owner")
        assert await store.claim(jobs[0]["id"], worker_id="worker")
        assert await store.active_loads(principal_id="owner") == {
            "agent-a": 2,
            "agent-b": 1,
        }
        assert await store.active_loads(principal_id="other") == {"agent-a": 1}
    asyncio.run(scenario())



def test_dependency_status_reports_ready_waiting_and_owner_scope(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        records = await store.submit_many([
            {"task": "research", "principal_id": "owner", "task_key": "research"},
            {"task": "build", "principal_id": "owner", "task_key": "build",
             "depends_on": ("research",)},
            {"task": "other owner task", "principal_id": "other", "task_key": "other"},
        ])
        state = await store.dependency_status(
            principal_id="owner", job_ids=[records[0]["id"], records[1]["id"], records[2]["id"]],
        )
        assert records[0]["id"] in state
        assert records[2]["id"] not in state
        assert state[records[1]["id"]] == {
            "total": 1, "completed": 0, "failed": 0, "waiting": 1, "ready": False,
        }
        assert state[records[0]["id"]]["ready"] is True
        assert await store.dependency_status(principal_id="owner", job_ids=[]) == {}
    asyncio.run(scenario())


def test_fair_claiming_rotates_between_owners_and_enforces_per_owner_quota(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"), max_running_per_owner=1)
        a1 = await store.submit("owner-a urgent", principal_id="owner-a", priority=100)
        a2 = await store.submit("owner-a next", principal_id="owner-a", priority=90)
        b1 = await store.submit("owner-b normal", principal_id="owner-b", priority=0)
        first = await store.claim_next(worker_id="worker-1")
        assert first["id"] == a1["id"]
        second = await store.claim_next(worker_id="worker-2")
        assert second["id"] == b1["id"]
        # Both owners have consumed their single running slot.
        assert await store.claim_next(worker_id="worker-3") is None
        assert (await store.get(a2["id"]))["status"] == "queued"
        assert await store.finish(a1["id"], worker_id="worker-1", result={"ok": True})
        third = await store.claim_next(worker_id="worker-3")
        assert third["id"] == a2["id"]
    asyncio.run(scenario())


def test_explicit_claim_obeys_owner_concurrency_quota(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"), max_running_per_owner=1)
        first = await store.submit("first", principal_id="owner")
        second = await store.submit("second", principal_id="owner")
        assert await store.claim(first["id"], worker_id="worker-a")
        assert await store.claim(second["id"], worker_id="worker-b") is None
        assert (await store.get(second["id"]))["status"] == "queued"
    asyncio.run(scenario())


def test_owner_quota_configuration_must_be_positive_integer(tmp_path):
    for invalid in (0, -1, True, 1.5):
        try:
            SQLiteJobStore(str(tmp_path / f"jobs-{invalid}.sqlite3"), max_running_per_owner=invalid)
        except ValueError:
            pass
        else:
            raise AssertionError("Invalid per-owner quota must be rejected")


def test_resource_label_validation_rejects_unhashable_values_as_value_error(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        for invalid in ([["gpu"]], [{"name": "gpu"}], [None], [1]):
            try:
                await store.submit("invalid labels", required_labels=invalid)
            except ValueError:
                pass
            else:
                raise AssertionError("Invalid resource labels must raise ValueError")
    asyncio.run(scenario())



def test_worker_resource_capacity_is_reserved_atomically_and_released_on_finish(tmp_path):
    from sofia_runtime.resource_pool import ResourceVector

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        capacity = ResourceVector(cpu_millicores=2000, memory_mib=2048)
        request = {"cpu_millicores": 1500, "memory_mib": 1024}
        first, second = await store.submit_many([
            {"task": "first", "principal_id": "owner", "resource_requirements": request},
            {"task": "second", "principal_id": "owner", "resource_requirements": request},
        ])
        claimed = await store.claim_next(
            worker_id="worker-a", worker_capacity=capacity, lease_seconds=60,
        )
        assert claimed and claimed["id"] == first["id"]
        assert await store.claim_next(
            worker_id="worker-a", worker_capacity=capacity, lease_seconds=60,
        ) is None
        # Capacity is scoped per worker, not globally across the whole queue.
        other_worker = await store.claim_next(
            worker_id="worker-b", worker_capacity=capacity, lease_seconds=60,
        )
        assert other_worker and other_worker["id"] == second["id"]
        assert await store.finish(first["id"], worker_id="worker-a", result={"ok": True})
        third = await store.submit(
            "third", principal_id="owner", resource_requirements=request,
        )
        next_job = await store.claim_next(
            worker_id="worker-a", worker_capacity=capacity, lease_seconds=60,
        )
        assert next_job and next_job["id"] == third["id"]
    asyncio.run(scenario())


def test_explicit_claim_cannot_bypass_worker_resource_capacity(tmp_path):
    from sofia_runtime.resource_pool import ResourceVector

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        capacity = ResourceVector(cpu_millicores=1000, memory_mib=1024)
        job = await store.submit(
            "oversized", principal_id="owner",
            resource_requirements={"cpu_millicores": 1500, "memory_mib": 512},
        )
        assert await store.claim(
            job["id"], worker_id="worker-a", worker_capacity=capacity,
        ) is None
        assert (await store.get(job["id"]))["status"] == "queued"
    asyncio.run(scenario())


def test_expired_lease_keeps_resource_reservation_until_owner_reconciliation(tmp_path):
    from sofia_runtime.resource_pool import ResourceVector

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        capacity = ResourceVector(cpu_millicores=2000, memory_mib=2048)
        request = {"cpu_millicores": 1500, "memory_mib": 1024}
        first, second = await store.submit_many([
            {"task": "uncertain", "principal_id": "owner", "resource_requirements": request},
            {"task": "waiting", "principal_id": "owner", "resource_requirements": request},
        ])
        assert await store.claim(
            first["id"], worker_id="worker-a", worker_capacity=capacity, lease_seconds=0.01,
        )
        await asyncio.sleep(0.03)
        assert await store.claim_next(
            worker_id="worker-a", worker_capacity=capacity, lease_seconds=60,
        ) is None
        assert (await store.get(first["id"]))["status"] == "failed"
        # Uncertain capacity remains consumed, so a different job cannot be claimed.
        assert await store.claim(
            second["id"], worker_id="worker-a", worker_capacity=capacity,
        ) is None
        assert await store.requeue_after_reconciliation(
            first["id"], principal_id="owner", confirmed_no_side_effect=True,
            reconciliation_note="Verified process stopped and no side effect occurred.",
        )
        assert await store.claim(
            first["id"], worker_id="worker-a", worker_capacity=capacity,
        )
    asyncio.run(scenario())


def test_resource_requirements_reject_unknown_or_invalid_units(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        for resources in (
            {"cpu_millicores": -1},
            {"memory_mib": True},
            {"accelerator_magic": 1},
        ):
            try:
                await store.submit("invalid", principal_id="owner", resource_requirements=resources)
            except ValueError:
                pass
            else:
                raise AssertionError("Invalid resource vector must be rejected")
    asyncio.run(scenario())



def test_claim_next_skips_unfit_high_priority_job_for_later_fitting_job(tmp_path):
    from sofia_runtime.resource_pool import ResourceVector

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        oversized = await store.submit(
            "large job", principal_id="owner", priority=10,
            resource_requirements={"cpu_millicores": 1800},
        )
        fitting = await store.submit(
            "small job", principal_id="owner", priority=0,
            resource_requirements={"cpu_millicores": 500},
        )
        claimed = await store.claim_next(
            worker_id="worker-a",
            worker_capacity=ResourceVector(cpu_millicores=1000),
            lease_seconds=60,
        )
        assert claimed and claimed["id"] == fitting["id"]
        assert (await store.get(oversized["id"]))["status"] == "queued"
    asyncio.run(scenario())



def test_workers_in_same_resource_pool_share_one_capacity_budget(tmp_path):
    from sofia_runtime.resource_pool import ResourceVector

    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        capacity = ResourceVector(cpu_millicores=2000, memory_mib=2048)
        request = {"cpu_millicores": 1500, "memory_mib": 1024}
        first, second = await store.submit_many([
            {"task": "first process", "principal_id": "owner", "resource_requirements": request},
            {"task": "second process", "principal_id": "owner", "resource_requirements": request},
        ])
        a = await store.claim_next(
            worker_id="process-a", resource_pool_id="host-1",
            worker_capacity=capacity, lease_seconds=60,
        )
        assert a and a["id"] == first["id"]
        b = await store.claim_next(
            worker_id="process-b", resource_pool_id="host-1",
            worker_capacity=capacity, lease_seconds=60,
        )
        assert b is None
        # A different host has its own capacity budget.
        c = await store.claim_next(
            worker_id="process-c", resource_pool_id="host-2",
            worker_capacity=capacity, lease_seconds=60,
        )
        assert c and c["id"] == second["id"]
    asyncio.run(scenario())
