import asyncio
import json

from sofia_runtime.army import ArmyAgent, ArmyDefinition, SQLiteArmyStore
from sofia_runtime.worker import DurableWorker


def _definition():
    return ArmyDefinition(
        id="army", name="Test Army", commander_agent_id="lead",
        agents=[
            ArmyAgent(
                id="lead", name="Commander", role="commander",
                objective="Coordinate and review",
            ),
            ArmyAgent(
                id="builder", name="Builder", role="builder",
                objective="Complete assigned work",
            ),
        ],
    )


class _CancellingBrain:
    def __init__(self, cancel_on_run_id, *, first_summary=None):
        self.cancel_on_run_id = cancel_on_run_id
        self.first_summary = first_summary
        self.calls = 0

    async def run(self, task, *, principal_id, run_id, cancelled):
        self.calls += 1
        if run_id.endswith(":army:supervision") and self.first_summary is not None:
            return {"completed": True, "summary": self.first_summary}
        if run_id.endswith(self.cancel_on_run_id):
            cancelled.set()
            return {"completed": False, "summary": "Cancelled cooperatively"}
        return {"completed": True, "summary": "{}"}


async def _run_cancel_case(tmp_path, *, cancel_on_run_id, first_summary=None):
    store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
    await store.create("owner", _definition())
    cancelled = asyncio.Event()
    brain = _CancellingBrain(cancel_on_run_id, first_summary=first_summary)
    worker = DurableWorker(None, brain, army_store=store)
    result = await worker._run_army(
        {
            "id": "job-1",
            "principal_id": "owner",
            "task": "Test cancellation",
            "payload": {"army_id": "army"},
        },
        cancelled,
    )
    assert result["completed"] is False
    assert result["state"] == "cancelled"
    return brain


def test_army_execution_cancellation_is_not_reported_as_failure(tmp_path):
    brain = asyncio.run(_run_cancel_case(
        tmp_path, cancel_on_run_id=":army:0",
    ))
    assert brain.calls == 1


def test_army_commander_review_cancellation_is_not_reported_as_failure(tmp_path):
    brain = asyncio.run(_run_cancel_case(
        tmp_path, cancel_on_run_id=":army:supervision",
    ))
    assert brain.calls == 3


def test_army_rework_cancellation_is_not_reported_as_failure(tmp_path):
    brain = asyncio.run(_run_cancel_case(
        tmp_path,
        cancel_on_run_id=":army:rework:0",
        first_summary=json.dumps({
            "status": "partial",
            "findings": "One gap remains",
            "rework_agent_ids": ["builder"],
        }),
    ))
    assert brain.calls == 4
