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
        history = await store.get_attempts(job["id"], principal_id="owner")
        assert [item["event"] for item in history] == ["started", "lease_expired"]
        assert history[-1]["failure_class"] == "uncertain_side_effect"
        assert not await store.finish(job["id"], worker_id="worker-a", result="stale")
    asyncio.run(scenario())


def test_claim_rejects_invalid_lease_parameters(tmp_path) -> None:
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("task", principal_id="owner")
        for worker_id, lease in [
            ("", 10), ("worker", 0), ("worker", -1),
            ("worker", float("nan")), ("worker", float("inf")),
        ]:
            try:
                await store.claim(job["id"], worker_id=worker_id, lease_seconds=lease)
            except ValueError:
                pass
            else:
                raise AssertionError("Expected invalid lease parameters to fail")
        assert await store.claim(job["id"], worker_id="worker", lease_seconds=60)
        for lease in (0, -1, float("nan"), float("inf")):
            try:
                await store.heartbeat(job["id"], worker_id="worker", lease_seconds=lease)
            except ValueError:
                pass
            else:
                raise AssertionError("Expected invalid heartbeat lease to fail")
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

    async def run(self, task, *, principal_id=None, run_id=None, cancelled=None, agent_id=None):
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




def test_worker_routes_agents_to_allowlisted_profiles_and_preserves_gateway(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class ProfileBrain:
        def __init__(self, name, gateway):
            self.name, self.gateway, self.calls = name, gateway, []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None, agent_id=None):
            self.calls.append((task, principal_id, run_id, agent_id))
            return {"completed": True, "summary": '{"status":"complete","findings":"ok","rework_agent_ids":[]}'}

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
        gateway = object()
        default = ProfileBrain("default", gateway)
        research = ProfileBrain("research", gateway)
        job = await jobs.submit("Research", principal_id="owner",
                                payload={"kind": "army_execution", "army_id": "profile-army"})
        worker = DurableWorker(
            jobs, default, worker_id="profile-worker", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
            brain_resolver={"default": default, "research": research}.get,
        )
        result = await worker.run_once()
        assert result and result["state"] == "finished"
        assert len(research.calls) == 1
        assert len(default.calls) == 2
        assert research.calls[0][2] == f"{job['id']}:army:1"
        assert research.calls[0][3] == "researcher"
        assert all(call[3] == "lead" for call in default.calls)

    asyncio.run(scenario())


def test_worker_rejects_profile_brain_with_different_gateway(tmp_path) -> None:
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
            id="isolated-army", name="Isolated", commander_agent_id="lead",
            agents=[
                ArmyAgent(id="lead", name="Lead", role="commander", objective="Lead"),
                ArmyAgent(id="worker", name="Worker", role="builder", objective="Build",
                          model_profile="isolated"),
            ],
        ))
        default = GatewayBrain(object())
        other = GatewayBrain(object())
        job = await jobs.submit("Build", principal_id="owner",
                                payload={"kind": "army_execution", "army_id": "isolated-army"})
        worker = DurableWorker(
            jobs, default, worker_id="isolated-worker", lease_seconds=3,
            heartbeat_interval=0.5, army_store=armies,
            brain_resolver={"default": default, "isolated": other}.get,
        )
        result = await worker.run_once()
        persisted = await jobs.get(job["id"])
        assert result and result["state"] == "failed"
        assert persisted["status"] == "failed"
        assert "same authorized tool gateway" in persisted["error"]

    asyncio.run(scenario())



def test_army_rework_uses_nested_identity_and_preserves_agent_attribution(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker
    from sofia_runtime.army_metrics import SQLiteArmyMetricsStore

    class ReworkBrain:
        def __init__(self):
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None, agent_id=None):
            self.calls.append({
                "task": task, "principal_id": principal_id,
                "run_id": run_id, "agent_id": agent_id,
            })
            if run_id.endswith(":army:supervision"):
                return {
                    "completed": True,
                    "summary": (
                        '{"status":"partial","findings":"child specialist needs follow-up",'
                        '"rework_targets":[{"army_id":"child","agent_id":"worker"}]}'
                    ),
                }
            return {
                "completed": True,
                "summary": '{"status":"complete","findings":"verified","rework_agents":[]}',
            }

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        child = ArmyDefinition(
            id="child", name="Child", commander_agent_id="child-lead",
            agents=[
                ArmyAgent(id="child-lead", name="Child lead", role="commander", objective="Coordinate"),
                ArmyAgent(id="worker", name="Child worker", role="builder", objective="Build child"),
            ],
        )
        parent = ArmyDefinition(
            id="root", name="Root", commander_agent_id="root-lead",
            agents=[
                ArmyAgent(id="root-lead", name="Root lead", role="commander", objective="Coordinate"),
                ArmyAgent(id="worker", name="Root worker", role="builder", objective="Build root"),
            ],
            child_army_ids=["child"],
        )
        await armies.create("owner", child)
        await armies.create("owner", parent)
        brain = ReworkBrain()
        job = await jobs.submit(
            "Build the system", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "root"},
        )
        worker = DurableWorker(
            jobs, brain, worker_id="army-lifecycle", lease_seconds=5,
            heartbeat_interval=1, army_store=armies,
        )
        outcome = await worker.run_once()
        assert outcome and outcome["state"] == "finished"
        result = outcome["result"]
        assert result["completed"] is True
        assert result["rework"]["targets"] == [{"army_id": "child", "agent_id": "worker"}]
        rework_calls = [call for call in brain.calls if ":army:rework:" in call["run_id"]]
        assert len(rework_calls) == 1
        assert rework_calls[0]["agent_id"] == "worker"
        assert "Build child" in rework_calls[0]["task"]
        assert rework_calls[0]["principal_id"] == "owner"
        assert rework_calls[0]["run_id"] == f"{job['id']}:army:rework:0"

        metrics = SQLiteArmyMetricsStore(str(tmp_path / "armies.sqlite3"))
        child_metrics = await metrics.summary(owner_id="owner", army_id="child")
        child_lead = next(row for row in child_metrics if row["agent_id"] == "child-lead")
        assert child_lead["attempts"] == 1
        root_metrics = await metrics.summary(owner_id="owner", army_id="root")
        root_lead = next(row for row in root_metrics if row["agent_id"] == "root-lead")
        assert root_lead["attempts"] == 1
        assert root_lead["supervision_attempts"] == 2
        child_worker = next(row for row in child_metrics if row["agent_id"] == "worker")
        assert child_worker["rework_attempts"] == 1

    asyncio.run(scenario())


def test_army_rework_rejects_ambiguous_legacy_agent_ids_in_nested_armies(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class AmbiguousDirectiveBrain:
        def __init__(self):
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None, agent_id=None):
            self.calls.append(run_id)
            if run_id.endswith(":army:supervision"):
                return {
                    "completed": True,
                    "summary": '{"status":"partial","findings":"ambiguous","rework_agent_ids":["worker"]}',
                }
            return {"completed": True, "summary": '{"status":"complete","rework_agent_ids":[]}'}

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner", ArmyDefinition(
            id="child", name="Child", commander_agent_id="child-lead",
            agents=[
                ArmyAgent(id="child-lead", name="Child lead", role="commander", objective="Coordinate"),
                ArmyAgent(id="worker", name="Child worker", role="builder", objective="Build child"),
            ],
        ))
        await armies.create("owner", ArmyDefinition(
            id="root", name="Root", commander_agent_id="root-lead",
            agents=[
                ArmyAgent(id="root-lead", name="Root lead", role="commander", objective="Coordinate"),
                ArmyAgent(id="worker", name="Root worker", role="builder", objective="Build root"),
            ],
            child_army_ids=["child"],
        ))
        brain = AmbiguousDirectiveBrain()
        job = await jobs.submit(
            "Build", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "root"},
        )
        worker = DurableWorker(
            jobs, brain, worker_id="army-ambiguous", lease_seconds=5,
            heartbeat_interval=1, army_store=armies,
        )
        outcome = await worker.run_once()
        assert outcome and outcome["state"] == "finished"
        assert outcome["result"]["rework"]["attempted"] == 0
        assert not any(":army:rework:" in call for call in brain.calls)

    asyncio.run(scenario())



def test_army_job_completion_preserves_partial_task_verdict(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class PartialSupervisor:
        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None, agent_id=None):
            if run_id.endswith(":army:supervision"):
                return {
                    "completed": True,
                    "summary": '{"status":"partial","findings":"evidence is incomplete","rework_agents":[]}',
                }
            return {"completed": True, "summary": "Agent work submitted."}

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner", ArmyDefinition(
            id="partial-army", name="Partial", commander_agent_id="lead",
            agents=[ArmyAgent(
                id="lead", name="Lead", role="commander",
                objective="Coordinate and review",
            )],
        ))
        job = await jobs.submit(
            "Research", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "partial-army"},
        )
        worker = DurableWorker(
            jobs, PartialSupervisor(), worker_id="partial-verdict",
            lease_seconds=5, heartbeat_interval=1, army_store=armies,
        )
        outcome = await worker.run_once()
        assert outcome and outcome["state"] == "finished"
        assert outcome["result"]["completed"] is True
        assert outcome["result"]["task_status"] == "partial"
        persisted = await jobs.get(job["id"])
        assert persisted["status"] == "completed"

    asyncio.run(scenario())



def test_durable_worker_runs_dependency_agents_before_dependents(tmp_path) -> None:
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class OrderedBrain:
        def __init__(self):
            self.agent_order = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None, agent_id=None):
            if ":army:supervision" in run_id:
                return {"completed": True, "summary": '{"status":"complete","rework_targets":[]}'}
            self.agent_order.append(agent_id)
            return {"completed": True, "summary": f"completed {agent_id}"}

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await armies.create("owner", ArmyDefinition(
            id="workflow", name="Workflow", commander_agent_id="lead",
            agents=[
                ArmyAgent(
                    id="writer", name="Writer", role="writer", objective="Write report",
                    depends_on_agent_ids=["analyst"],
                ),
                ArmyAgent(id="lead", name="Lead", role="commander", objective="Coordinate"),
                ArmyAgent(id="analyst", name="Analyst", role="analyst", objective="Analyze"),
            ],
        ))
        brain = OrderedBrain()
        await jobs.submit(
            "Prepare report", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "workflow"},
        )
        worker = DurableWorker(
            jobs, brain, worker_id="dependency-order", lease_seconds=5,
            heartbeat_interval=1, army_store=armies,
        )
        outcome = await worker.run_once()
        assert outcome and outcome["state"] == "finished"
        assert brain.agent_order == ["lead", "analyst", "writer"]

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
        assert not await store.save_checkpoint(
            job["id"], worker_id="worker-b", checkpoint={"wrong_worker": True},
        )
        checkpoint = {
            "version": 1,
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
            "version": 2,
            "task_fingerprint": __import__("hashlib").sha256(
                "continue army".encode("utf-8")
            ).hexdigest(),
            "plan_fingerprint": __import__("hashlib").sha256(
                __import__("json").dumps(
                    [
                {
                    "army_id": "root", "agent_id": "lead", "name": "Lead",
                    "role": "commander", "objective": "Coordinate",
                    "depends_on_agent_ids": [], "capability_labels": [],
                    "model_profile": "default",
                },
                {
                    "army_id": "root", "agent_id": "analyst", "name": "Analyst",
                    "role": "analyst", "objective": "Analyze",
                    "depends_on_agent_ids": [], "capability_labels": [],
                    "model_profile": "default",
                },
            ], ensure_ascii=False, sort_keys=True, separators=(",", ":")
                ).encode("utf-8")
            ).hexdigest(),
            "completed_agents": [{"army_id": "root", "agent_id": "lead"}],
            "reports": [{"army_id": "root", "agent_id": "lead", "summary": "lead done"}],
        }
        assert await jobs.save_checkpoint(job["id"], worker_id="worker", checkpoint=checkpoint)
        brain = Brain()
        worker = DurableWorker(
            jobs, brain, worker_id="worker", army_store=armies, lease_seconds=60,
        )
        current = await jobs.get(job["id"])
        result = await worker._run_army(current, asyncio.Event())
        assert result["state"] == "completed"
        assert brain.calls[0] == f"{job['id']}:army:1"
        assert brain.calls[1] == f"{job['id']}:army:supervision"

    asyncio.run(scenario())


def test_army_checkpoint_rejects_changed_task_or_definition(tmp_path):
    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        definition = ArmyDefinition(
            id="root", name="Root", commander_agent_id="lead",
            agents=[ArmyAgent(
                id="lead", name="Lead", role="commander", objective="Coordinate",
            )],
        )
        await armies.create("owner", definition)
        job = await jobs.submit(
            "original task", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "root"},
        )
        assert await jobs.claim(job["id"], worker_id="worker", lease_seconds=60)
        checkpoint = {
            "version": 2,
            "task_fingerprint": __import__("hashlib").sha256(
                "different task".encode("utf-8")
            ).hexdigest(),
            "plan_fingerprint": __import__("hashlib").sha256(
                __import__("json").dumps(
                    [{
                "army_id": "root", "agent_id": "lead", "name": "Lead",
                "role": "commander", "objective": "Coordinate",
                "depends_on_agent_ids": [], "capability_labels": [],
                "model_profile": "default",
            }], ensure_ascii=False, sort_keys=True, separators=(",", ":")
                ).encode("utf-8")
            ).hexdigest(),
            "completed_agents": [{"army_id": "root", "agent_id": "lead"}],
            "reports": [{"army_id": "root", "agent_id": "lead", "summary": "done"}],
        }
        assert await jobs.save_checkpoint(job["id"], worker_id="worker", checkpoint=checkpoint)
        worker = DurableWorker(
            jobs, object(), worker_id="worker", army_store=armies, lease_seconds=60,
        )
        current = await jobs.get(job["id"])
        try:
            await worker._run_army(current, asyncio.Event())
        except ValueError as exc:
            assert "changed since checkpoint" in str(exc)
        else:
            raise AssertionError("changed task must invalidate checkpoint")

    asyncio.run(scenario())



def test_army_checkpoint_supports_more_completed_agents_than_report_window(tmp_path):
    import hashlib
    import json

    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class ReviewOnlyBrain:
        def __init__(self):
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.calls.append(run_id)
            return {"completed": True, "summary": '{"status":"complete","rework_targets":[]}'}

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        agents = [ArmyAgent(
            id="lead", name="Lead", role="commander", objective="Coordinate",
        )]
        agents.extend(
            ArmyAgent(
                id=f"worker-{index}", name=f"Worker {index}",
                role="worker", objective=f"Task {index}",
            )
            for index in range(17)
        )
        definition = ArmyDefinition(
            id="root", name="Root", commander_agent_id="lead", agents=agents,
        )
        await armies.create("owner", definition)
        job = await jobs.submit(
            "large checkpoint", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "root"},
        )
        assert await jobs.claim(job["id"], worker_id="worker", lease_seconds=60)
        plan_identity = [
            {
                "army_id": "root", "agent_id": agent.id, "name": agent.name,
                "role": agent.role, "objective": agent.objective,
                "depends_on_agent_ids": [], "capability_labels": [],
                "model_profile": "default",
            }
            for agent in agents
        ]
        completed = [
            {"army_id": "root", "agent_id": agent.id} for agent in agents
        ]
        checkpoint = {
            "version": 2,
            "task_fingerprint": hashlib.sha256(b"large checkpoint").hexdigest(),
            "plan_fingerprint": hashlib.sha256(json.dumps(
                plan_identity, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
            ).encode("utf-8")).hexdigest(),
            "completed_agents": completed,
            "reports": [
                {"army_id": "root", "agent_id": agent.id, "summary": f"{agent.id} done"}
                for agent in agents[-16:]
            ],
        }
        assert await jobs.save_checkpoint(job["id"], worker_id="worker", checkpoint=checkpoint)
        brain = ReviewOnlyBrain()
        worker = DurableWorker(
            jobs, brain, worker_id="worker", army_store=armies, lease_seconds=60,
        )
        result = await worker._run_army(await jobs.get(job["id"]), asyncio.Event())
        assert result["state"] == "completed"
        assert len(result["outcomes"]) == len(agents)
        assert len(brain.calls) == 1
        assert brain.calls[0] == f"{job['id']}:army:supervision"

    asyncio.run(scenario())



def test_expired_army_job_resumes_checkpoint_only_after_owner_reconciliation(tmp_path):
    import hashlib
    import json

    from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class Brain:
        def __init__(self):
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.calls.append(run_id)
            if run_id.endswith(":supervision"):
                return {"completed": True, "summary": '{"status":"complete","rework_targets":[]}'}
            return {"completed": True, "summary": f"completed {run_id}"}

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
            "resume after review", principal_id="owner",
            payload={"kind": "army_execution", "army_id": "root"},
        )
        assert await jobs.claim(job["id"], worker_id="worker-a", lease_seconds=0.2)
        identity = [
            {
                "army_id": "root", "agent_id": agent.id, "name": agent.name,
                "role": agent.role, "objective": agent.objective,
                "depends_on_agent_ids": [], "capability_labels": [],
                "model_profile": "default",
            }
            for agent in definition.agents
        ]
        checkpoint = {
            "version": 2,
            "task_fingerprint": hashlib.sha256(
                "resume after review".encode("utf-8")
            ).hexdigest(),
            "plan_fingerprint": hashlib.sha256(json.dumps(
                identity, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
            ).encode("utf-8")).hexdigest(),
            "completed_agents": [{"army_id": "root", "agent_id": "lead"}],
            "reports": [{"army_id": "root", "agent_id": "lead", "summary": "lead finished"}],
        }
        assert await jobs.save_checkpoint(job["id"], worker_id="worker-a", checkpoint=checkpoint)
        await asyncio.sleep(0.25)
        assert await jobs.claim_next(worker_id="worker-b", lease_seconds=60) is None
        expired = await jobs.get(job["id"])
        assert expired["status"] == "failed"
        assert "outcome is uncertain" in expired["error"]
        try:
            await jobs.requeue_after_reconciliation(
                job["id"], principal_id="owner", confirmed_no_side_effect=False,
                reconciliation_note="No side effects confirmed",
            )
        except ValueError as exc:
            assert "no-side-effect confirmation" in str(exc)
        else:
            raise AssertionError("requeue must require explicit no-side-effect confirmation")
        assert await jobs.requeue_after_reconciliation(
            job["id"], principal_id="owner", confirmed_no_side_effect=True,
            reconciliation_note="Reviewed external systems; no side effects occurred",
        )
        brain = Brain()
        worker = DurableWorker(
            jobs, brain, worker_id="worker-b", army_store=armies, lease_seconds=60,
        )
        result = await worker.run_once()
        assert result and result["state"] == "finished"
        assert brain.calls == [
            f"{job['id']}:army:1",
            f"{job['id']}:army:supervision",
        ]
        completed = await jobs.get(job["id"])
        assert completed["status"] == "completed"
        history = await jobs.get_attempts(job["id"], principal_id="owner")
        assert [item["event"] for item in history] == [
            "started", "lease_expired", "reconciled_requeue", "started", "completed",
        ]

    asyncio.run(scenario())



def test_failure_classification_and_bounded_safe_retry(tmp_path):
    import sqlite3
    import time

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
            claim = await store.claim(
                job["id"], worker_id=f"worker-{attempt}", lease_seconds=60,
            )
            if claim is None:
                with sqlite3.connect(store.database) as db:
                    db.execute(
                        "UPDATE sofia_jobs SET next_attempt_at=? WHERE id=?",
                        (time.time() - 1, job["id"]),
                    )
                claim = await store.claim(
                    job["id"], worker_id=f"worker-{attempt}", lease_seconds=60,
                )
            assert claim is not None and claim["attempt_count"] == attempt
            assert await store.finish(
                job["id"], worker_id=f"worker-{attempt}",
                error="known safe pre-dispatch error", failure_class="retryable",
            )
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
            assert await store.finish(
                job["id"], worker_id="worker", error="failed",
                failure_class=failure_class,
            )
            saved = await store.get(job["id"])
            assert saved["status"] == "failed"
            assert saved["next_attempt_at"] is None
            assert await store.claim(job["id"], worker_id="worker-2") is None

    asyncio.run(scenario())



def test_worker_reports_retry_scheduled_only_for_explicit_safe_pre_dispatch_failure(tmp_path):
    from sofia_runtime.jobs import SafeRetryableJobError
    from sofia_runtime.worker import DurableWorker

    class SafePreDispatchBrain:
        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            raise SafeRetryableJobError("provider request was rejected before dispatch")

    async def scenario():
        jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await jobs.submit("safe retry", principal_id="owner")
        worker = DurableWorker(
            jobs, SafePreDispatchBrain(), worker_id="safe-retry-worker",
            lease_seconds=60,
        )
        result = await worker.run_once()
        assert result and result["state"] == "retry_scheduled"
        assert result["failure_class"] == "retryable"
        saved = await jobs.get(job["id"])
        assert saved["status"] == "queued"
        assert saved["attempt_count"] == 1
        assert saved["failure_class"] == "retryable"
        assert saved["next_attempt_at"] is not None
        assert await worker.run_once() is None

    asyncio.run(scenario())



def test_job_delete_cascades_attempts_and_checkpoints(tmp_path):
    async def scenario():
        store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
        job = await store.submit("cleanup", principal_id="owner")
        assert await store.claim(job["id"], worker_id="worker", lease_seconds=60)
        assert await store.save_checkpoint(
            job["id"], worker_id="worker",
            checkpoint={"version": 1, "completed_agents": [], "reports": []},
        )
        with store._connect() as db:
            db.execute("DELETE FROM sofia_jobs WHERE id=?", (job["id"],))
            attempts = db.execute(
                "SELECT COUNT(*) FROM sofia_job_attempts WHERE job_id=?", (job["id"],)
            ).fetchone()[0]
            checkpoints = db.execute(
                "SELECT COUNT(*) FROM sofia_job_checkpoints WHERE job_id=?", (job["id"],)
            ).fetchone()[0]
        assert attempts == 0
        assert checkpoints == 0

    asyncio.run(scenario())
