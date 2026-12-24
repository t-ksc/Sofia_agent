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



def test_durable_worker_executes_army_through_owner_scoped_brain_sequentially(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class TrackingBrain:
        def __init__(self):
            self.calls = []
            self.active = 0
            self.max_active = 0

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            self.calls.append((task, principal_id, run_id))
            await asyncio.sleep(0)
            self.active -= 1
            summary = '{"status":"complete","findings":"All assigned work reviewed","rework_agent_ids":[]}'
            return {"completed": True, "summary": summary}

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner-a", ArmyDefinition(
            id="research-army", name="Research Army", commander_agent_id="lead",
            agents=[
                ArmyAgent(id="worker", name="Researcher", role="researcher",
                          objective="Gather evidence", model_profile="research"),
                ArmyAgent(id="lead", name="Commander", role="commander",
                          objective="Coordinate and review"),
            ],
            max_concurrency=4,
        ))
        brain = TrackingBrain()
        job = await jobs.submit(
            "Investigate the requested topic", principal_id="owner-a",
            payload={"kind": "army_execution", "army_id": "research-army"},
        )
        worker = DurableWorker(
            jobs, brain, worker_id="army-worker", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
        )

        outcome = await worker.run_once()
        persisted = await jobs.get(job["id"])

        assert outcome and outcome["state"] == "finished"
        assert persisted["status"] == "completed"
        assert len(brain.calls) == 3  # commander, worker, final supervision
        assert [call[1] for call in brain.calls] == ["owner-a"] * 3
        assert brain.calls[0][2] == f"{job['id']}:army:0"
        assert brain.calls[1][2] == f"{job['id']}:army:1"
        assert brain.calls[2][2] == f"{job['id']}:army:supervision"
        assert "Your assigned role: commander" in brain.calls[0][0]
        assert "Your assigned role: researcher" in brain.calls[1][0]
        assert brain.max_active == 1  # max_concurrency is currently declarative only
        assert persisted["result"]["plan"]["max_concurrency"] == 4

    asyncio.run(scenario())


def test_durable_worker_cannot_execute_another_owners_army(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner-a", ArmyDefinition(
            id="private-army", name="Private Army", commander_agent_id="lead",
            agents=[ArmyAgent(
                id="lead", name="Lead", role="commander", objective="Coordinate",
            )],
        ))
        job = await jobs.submit(
            "Attempt cross-owner access", principal_id="owner-b",
            payload={"kind": "army_execution", "army_id": "private-army"},
        )
        worker = DurableWorker(
            jobs, _FakeBrain(), worker_id="army-worker", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
        )

        outcome = await worker.run_once()
        persisted = await jobs.get(job["id"])

        assert outcome and outcome["state"] == "failed"
        assert "ArmyNotFoundError" in outcome["error"]
        assert persisted["status"] == "failed"

    asyncio.run(scenario())


def test_army_budget_reserves_minimum_execution_before_any_brain_call(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner", ArmyDefinition(
            id="small-budget", name="Small Budget", commander_agent_id="lead",
            agents=[ArmyAgent(
                id="lead", name="Lead", role="commander", objective="Complete task",
            )],
            budget_units=1,
        ))
        brain = _FakeBrain()
        job = await jobs.submit(
            "Do a bounded task", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "small-budget"},
        )
        worker = DurableWorker(
            jobs, brain, worker_id="budget-worker", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
        )

        outcome = await worker.run_once()
        persisted = await jobs.get(job["id"])

        assert outcome and outcome["state"] == "finished"
        assert persisted["status"] == "failed"
        assert "budget cannot cover" in persisted["error"]
        assert brain.calls == []

    asyncio.run(scenario())


def test_army_budget_meters_brain_invocations_and_records_usage(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner", ArmyDefinition(
            id="exact-budget", name="Exact Budget", commander_agent_id="lead",
            agents=[ArmyAgent(
                id="lead", name="Lead", role="commander", objective="Complete task",
            )],
            budget_units=2,
        ))
        brain = _FakeBrain()
        job = await jobs.submit(
            "Do a bounded task", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "exact-budget"},
        )
        worker = DurableWorker(
            jobs, brain, worker_id="budget-worker", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
        )

        outcome = await worker.run_once()
        persisted = await jobs.get(job["id"])

        assert outcome and outcome["state"] == "finished"
        assert persisted["status"] == "completed"
        assert len(brain.calls) == 2  # one agent invocation plus root supervision
        assert persisted["result"]["budget"] == {
            "unit": "brain_invocation",
            "limit": 2,
            "used": 2,
            "remaining": 0,
            "provider_tokens_or_currency": "not_metered",
        }

    asyncio.run(scenario())


def test_durable_worker_routes_army_agents_through_allowlisted_brain_profiles(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class ProfileBrain:
        def __init__(self, name, gateway):
            self.name = name
            self.gateway = gateway
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.calls.append((task, principal_id, run_id))
            return {
                "completed": True,
                "summary": '{"status":"complete","findings":"Reviewed","rework_agent_ids":[]}',
                "profile": self.name,
            }

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner", ArmyDefinition(
            id="profile-army", name="Profile Army", commander_agent_id="lead",
            agents=[
                ArmyAgent(id="lead", name="Lead", role="commander", objective="Review"),
                ArmyAgent(id="researcher", name="Researcher", role="researcher",
                          objective="Research", model_profile="research"),
            ],
        ))
        shared_gateway = object()
        default_brain = ProfileBrain("default", shared_gateway)
        research_brain = ProfileBrain("research", shared_gateway)
        job = await jobs.submit(
            "Research and review", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "profile-army"},
        )
        worker = DurableWorker(
            jobs, default_brain, worker_id="profile-worker", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
            brain_resolver={"default": default_brain, "research": research_brain}.get,
        )
        outcome = await worker.run_once()
        assert outcome and outcome["state"] == "finished"
        assert len(default_brain.calls) == 2  # commander plus root supervision
        assert len(research_brain.calls) == 1
        assert research_brain.calls[0][2] == f"{job['id']}:army:1"

    asyncio.run(scenario())


def test_durable_worker_rejects_model_profile_with_different_tool_gateway(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class GatewayBrain(_FakeBrain):
        def __init__(self, gateway):
            super().__init__()
            self.gateway = gateway

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner", ArmyDefinition(
            id="isolated-army", name="Isolated Army", commander_agent_id="lead",
            agents=[
                ArmyAgent(id="lead", name="Lead", role="commander", objective="Lead"),
                ArmyAgent(id="worker", name="Worker", role="builder", objective="Build",
                          model_profile="untrusted-profile"),
            ],
        ))
        default_brain = GatewayBrain(object())
        alternate_brain = GatewayBrain(object())
        job = await jobs.submit(
            "Build safely", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "isolated-army"},
        )
        worker = DurableWorker(
            jobs, default_brain, worker_id="isolation-worker", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
            brain_resolver={"default": default_brain, "untrusted-profile": alternate_brain}.get,
        )
        outcome = await worker.run_once()
        persisted = await jobs.get(job["id"])
        assert outcome and outcome["state"] == "failed"
        assert persisted["status"] == "failed"
        assert "same authorized tool gateway" in persisted["error"]

    asyncio.run(scenario())
