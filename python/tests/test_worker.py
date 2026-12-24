import asyncio

from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
from sofia_runtime.worker import DurableWorker


class UnusedJobStore:
    pass


class ConcurrentBrain:
    def __init__(self):
        self.active = 0
        self.max_active = 0
        self.calls = []

    async def run(self, task, *, principal_id, run_id, cancelled):
        name = task.split("Agent: ", 1)[1].split(" (ID:", 1)[0]
        self.calls.append(name)
        if name == "Lead":
            return {"completed": True, "summary": "Commander plan"}
        self.active += 1
        self.max_active = max(self.max_active, self.active)
        try:
            await asyncio.sleep(0.03)
            assert principal_id == "owner-a"
            assert not cancelled.is_set()
            return {"completed": True, "summary": f"{name} complete"}
        finally:
            self.active -= 1


def test_army_worker_runs_commander_first_then_specialists_in_parallel(tmp_path):
    async def scenario():
        store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        definition = ArmyDefinition(
            id="army-a",
            name="Parallel team",
            commander_agent_id="lead",
            max_concurrency=2,
            agents=[
                ArmyAgent(id="lead", name="Lead", role="commander", objective="Plan the work"),
                ArmyAgent(id="worker-a", name="Worker A", role="builder", objective="Build part A"),
                ArmyAgent(id="worker-b", name="Worker B", role="tester", objective="Test part B"),
            ],
        )
        await store.create("owner-a", definition)
        brain = ConcurrentBrain()
        worker = DurableWorker(UnusedJobStore(), brain, army_store=store)
        result = await worker._run_army(
            {
                "id": "job-a",
                "principal_id": "owner-a",
                "task": "Build and verify a feature",
                "payload": {"army_id": "army-a"},
            },
            asyncio.Event(),
        )
        assert result["completed"] is True
        assert brain.calls[0] == "Lead"
        assert brain.max_active == 2
        assert len(result["outcomes"]) == 3

    asyncio.run(scenario())


def test_worker_exposes_bounded_configurable_army_expansion_limits():
    worker = DurableWorker(
        UnusedJobStore(), ConcurrentBrain(),
        army_max_agents=1024, army_max_graph=512,
        army_max_budget_units=10_000_000,
    )
    assert worker.army_max_agents == 1024
    assert worker.army_max_graph == 512
    assert worker.army_max_budget_units == 10_000_000

    try:
        DurableWorker(UnusedJobStore(), ConcurrentBrain(), army_max_agents=4097)
    except ValueError as error:
        assert "army_max_agents" in str(error)
    else:
        raise AssertionError("worker must reject army expansion limits above the hard ceiling")
