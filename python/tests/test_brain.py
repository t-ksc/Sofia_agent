import asyncio

from sofia_runtime.brain import ExecutionPlan, PlanStep, SofiaBrain, ToolCall
from sofia_runtime.security import ExecutionPolicy
from sofia_runtime.tools import RegistryToolGateway, SofiaTool, ToolRegistry


class Planner:
    async def plan(self, _task, *, available_tools):
        assert available_tools
        return ExecutionPlan("initial", "done", (
            PlanStep("one", "read", ToolCall("workspace.read_file", {"path": "README.md"})),
            PlanStep("two", "follow-up", ToolCall("workspace.read_file", {"path": "README.md"}), ("one",)),
        ))


def test_brain_executes_dependency_ordered_steps() -> None:
    async def read(_input, _context):
        return {"content": "ok"}
    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, read)
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    brain = SofiaBrain(planner=Planner(), gateway=gateway)
    result = asyncio.run(brain.run("inspect README"))
    assert result.completed
    assert len(result.observations) == 2


def test_brain_rejects_missing_dependency() -> None:
    class BadPlanner:
        async def plan(self, _task, *, available_tools):
            return ExecutionPlan("initial", "bad", (
                PlanStep("one", "read", ToolCall("workspace.read_file", {"path": "README.md"}), ("missing",)),
            ))
    async def read(_input, _context):
        return "ok"
    tool = SofiaTool("workspace.read_file", "Read", {"type": "object", "properties": {"path": {"type": "string"}}, "required": ["path"]}, read)
    result = asyncio.run(SofiaBrain(
        planner=BadPlanner(),
        gateway=RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy()),
    ).run("task"))
    assert not result.completed
    assert "dependency" in result.summary


def test_brain_requires_verifier_to_claim_verified_success() -> None:
    from sofia_runtime.brain import VerificationResult

    class PassingVerifier:
        async def verify(self, task, plan, observations):
            assert task == "inspect README"
            assert len(observations) == 2
            return VerificationResult(True, "Requested file was inspected", ("evidence-1",))

    async def read(_input, _context):
        return {"content": "ok"}

    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, read)
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    unverified = asyncio.run(SofiaBrain(planner=Planner(), gateway=gateway).run("inspect README"))
    assert unverified.completed
    assert not unverified.verified
    verified = asyncio.run(SofiaBrain(
        planner=Planner(), gateway=gateway, verifier=PassingVerifier(),
    ).run("inspect README"))
    assert verified.completed
    assert verified.verified
    assert verified.verification == {
        "passed": True,
        "summary": "Requested file was inspected",
        "evidence": ["evidence-1"],
    }


def test_brain_fails_when_verifier_rejects_result() -> None:
    from sofia_runtime.brain import VerificationResult

    class RejectingVerifier:
        async def verify(self, task, plan, observations):
            return VerificationResult(False, "Expected output was not found")

    async def read(_input, _context):
        return {"content": "ok"}

    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, read)
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(SofiaBrain(
        planner=Planner(), gateway=gateway, verifier=RejectingVerifier(),
    ).run("inspect README"))
    assert not result.completed
    assert not result.verified
    assert result.state.value == "failed"
    assert result.summary == "Verification failed: Expected output was not found"
