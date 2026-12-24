from dataclasses import dataclass

import pytest

from sofia_runtime.agent_directory import SQLiteAgentDirectory
from sofia_runtime.jobs import SQLiteJobStore
from sofia_runtime.worker import DurableWorker


@dataclass
class Result:
    completed: bool = True
    summary: str = "done"


class FakeBrain:
    def __init__(self):
        self.calls = 0

    async def run(self, task, **kwargs):
        self.calls += 1
        return Result()


@pytest.mark.asyncio
async def test_worker_denies_paused_or_unknown_agent_before_brain(tmp_path):
    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    await directory.register(owner_principal_id="owner", agent_id="agent-a", role="worker")
    await directory.set_status(
        owner_principal_id="owner", agent_id="agent-a", status="paused",
    )
    await jobs.submit_many([{
        "task": "do work",
        "principal_id": "owner",
        "execution_principal_id": "agent-a",
        "capability_scope": "default",
    }])
    brain = FakeBrain()
    worker = DurableWorker(jobs, brain, agent_directory=directory)
    outcome = await worker.run_once()
    assert outcome["state"] == "failed"
    assert brain.calls == 0


@pytest.mark.asyncio
async def test_worker_executes_active_registered_agent(tmp_path):
    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    await directory.register(owner_principal_id="owner", agent_id="agent-a", role="worker")
    await jobs.submit_many([{
        "task": "do work",
        "principal_id": "owner",
        "execution_principal_id": "agent-a",
        "capability_scope": "default",
    }])
    brain = FakeBrain()
    worker = DurableWorker(jobs, brain, agent_directory=directory)
    outcome = await worker.run_once()
    assert outcome["state"] == "finished"
    assert brain.calls == 1
