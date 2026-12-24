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
    from sofia_runtime.brain import BrainLimits, VerificationResult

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
        limits=BrainLimits(max_replans=0),
    ).run("inspect README"))
    assert not result.completed
    assert not result.verified
    assert result.state.value == "failed"
    assert "Expected output was not found" in result.summary


def test_brain_replans_after_tool_failure_with_bounded_recovery() -> None:
    class RecoveringPlanner:
        def __init__(self):
            self.plans = 0

        async def plan(self, task, *, available_tools):
            self.plans += 1
            assert available_tools
            if self.plans == 1:
                return ExecutionPlan("initial", "try read", (
                    PlanStep("attempt-1", "read", ToolCall("workspace.read_file", {"path": "README.md"})),
                ))
            assert "Recovery attempt 1" in task
            assert "attempt-1" in task
            return ExecutionPlan("recovery", "read after recovery", (
                PlanStep("attempt-2", "retry read", ToolCall("workspace.read_file", {"path": "README.md"})),
            ))

    async def read(_input, _context):
        read.attempts += 1
        if read.attempts == 1:
            raise RuntimeError("temporary filesystem failure")
        return {"content": "ok"}
    read.attempts = 0

    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, read)
    planner = RecoveringPlanner()
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(SofiaBrain(
        planner=planner, gateway=gateway,
    ).run("inspect README"))
    assert result.completed
    assert len(result.observations) == 2
    assert result.observations[0]["ok"] is False
    assert result.observations[1]["ok"] is True
    assert planner.plans == 2


def test_brain_stops_when_recovery_budget_is_exhausted() -> None:
    class AlwaysFailPlanner:
        def __init__(self):
            self.plans = 0

        async def plan(self, task, *, available_tools):
            self.plans += 1
            return ExecutionPlan("failure", "retry", (
                PlanStep(f"step-{self.plans}", "read", ToolCall("workspace.read_file", {"path": "README.md"})),
            ))

    async def read(_input, _context):
        raise RuntimeError("permanent failure")

    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, read)
    planner = AlwaysFailPlanner()
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(SofiaBrain(
        planner=planner, gateway=gateway,
        limits=__import__("sofia_runtime.brain", fromlist=["BrainLimits"]).BrainLimits(max_replans=1),
    ).run("inspect README"))
    assert not result.completed
    assert "after 1 recovery replans" in result.summary
    assert planner.plans == 2


def test_brain_recovers_from_verification_failure_without_repeating_completed_step() -> None:
    from sofia_runtime.brain import VerificationResult

    class CorrectivePlanner:
        def __init__(self):
            self.calls = 0

        async def plan(self, task, *, available_tools):
            self.calls += 1
            if self.calls == 1:
                return ExecutionPlan("initial", "perform action", (
                    PlanStep("action-1", "perform action", ToolCall("workspace.read_file", {"path": "README.md"})),
                ))
            assert "Verification recovery attempt 1" in task
            assert "action-1" in task
            return ExecutionPlan("corrective", "inspect result", (
                PlanStep("check-2", "recheck result", ToolCall("workspace.read_file", {"path": "README.md"})),
            ))

    class RecoveringVerifier:
        def __init__(self):
            self.calls = 0

        async def verify(self, task, plan, observations):
            self.calls += 1
            if self.calls == 1:
                return VerificationResult(False, "Need additional confirmation")
            return VerificationResult(True, "Evidence is now sufficient", ("check-2",))

    async def read(_input, _context):
        read.calls += 1
        return {"content": "confirmed"}
    read.calls = 0

    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, read)
    planner, verifier = CorrectivePlanner(), RecoveringVerifier()
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(SofiaBrain(
        planner=planner, verifier=verifier, gateway=gateway,
    ).run("inspect README"))
    assert result.completed and result.verified
    assert result.verification["summary"] == "Evidence is now sufficient"
    assert [item["step_id"] for item in result.observations] == ["action-1", "check-2"]
    assert read.calls == 2
    assert planner.calls == 2
    assert verifier.calls == 2


def test_brain_stops_after_verification_recovery_budget_is_exhausted() -> None:
    from sofia_runtime.brain import BrainLimits, VerificationResult

    class OnePlan:
        async def plan(self, task, *, available_tools):
            if "Verification recovery attempt" in task:
                return ExecutionPlan("empty-correction", "cannot safely correct", ())
            return ExecutionPlan("initial", "read", (
                PlanStep("only-step", "read", ToolCall("workspace.read_file", {"path": "README.md"})),
            ))

    class AlwaysReject:
        async def verify(self, task, plan, observations):
            return VerificationResult(False, "Evidence remains insufficient")

    async def read(_input, _context):
        return {"content": "ok"}

    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, read)
    result = asyncio.run(SofiaBrain(
        planner=OnePlan(), verifier=AlwaysReject(),
        gateway=RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy()),
        limits=BrainLimits(max_replans=1),
    ).run("inspect README"))
    assert not result.completed
    assert not result.verified
    assert result.verification["passed"] is False
    assert "after 1 recovery replans" in result.summary


def test_brain_blocks_duplicate_completed_write_during_verifier_recovery() -> None:
    from sofia_runtime.brain import BrainLimits, VerificationResult

    class Approval:
        async def request(self, **_kwargs):
            return True

    class DuplicateWritePlanner:
        def __init__(self):
            self.calls = 0

        async def plan(self, task, *, available_tools):
            self.calls += 1
            step_id = "write-1" if self.calls == 1 else "write-2"
            return ExecutionPlan("write", "write output", (
                PlanStep(step_id, "write output", ToolCall(
                    "workspace.write_file", {"path": "output.txt", "content": "hello"}
                )),
            ))

    class RejectOnce:
        async def verify(self, task, plan, observations):
            return VerificationResult(False, "Need another check")

    async def write(_input, _context):
        write.calls += 1
        return {"written": True}
    write.calls = 0

    tool = SofiaTool("workspace.write_file", "Write file", {
        "type": "object",
        "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
        "required": ["path", "content"],
        "additionalProperties": False,
    }, write)
    gateway = RegistryToolGateway(
        registry=ToolRegistry([tool]), policy=ExecutionPolicy(), approval=Approval(),
    )
    result = asyncio.run(SofiaBrain(
        planner=DuplicateWritePlanner(), verifier=RejectOnce(), gateway=gateway,
        limits=BrainLimits(max_replans=1),
    ).run("write output"))
    assert not result.completed
    assert "Repeated side-effecting tool attempt blocked" in result.summary
    assert write.calls == 1


def test_brain_does_not_retry_side_effect_after_uncertain_tool_failure() -> None:
    from sofia_runtime.brain import BrainLimits

    class Approval:
        async def request(self, **_kwargs):
            return True

    class RetryPlanner:
        def __init__(self):
            self.calls = 0

        async def plan(self, task, *, available_tools):
            self.calls += 1
            step_id = "write-first" if self.calls == 1 else "write-retry"
            return ExecutionPlan("write", "write file", (
                PlanStep(step_id, "write file", ToolCall(
                    "workspace.write_file", {"path": "output.txt", "content": "payload"}
                )),
            ))

    async def write_then_fail(_input, _context):
        write_then_fail.calls += 1
        # Simulate an external write that succeeded before its response was lost.
        raise RuntimeError("connection lost after write")
    write_then_fail.calls = 0

    tool = SofiaTool("workspace.write_file", "Write file", {
        "type": "object",
        "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
        "required": ["path", "content"],
        "additionalProperties": False,
    }, write_then_fail)
    planner = RetryPlanner()
    result = asyncio.run(SofiaBrain(
        planner=planner,
        gateway=RegistryToolGateway(
            registry=ToolRegistry([tool]), policy=ExecutionPolicy(), approval=Approval(),
        ),
        limits=BrainLimits(max_replans=1),
    ).run("write output"))
    assert not result.completed
    assert "Repeated side-effecting tool attempt blocked" in result.summary
    assert write_then_fail.calls == 1
    assert planner.calls == 2


def test_brain_times_out_tool_and_does_not_retry_uncertain_write() -> None:
    from sofia_runtime.brain import BrainLimits

    class Approval:
        async def request(self, **_kwargs):
            return True

    class RetryPlanner:
        def __init__(self):
            self.calls = 0

        async def plan(self, task, *, available_tools):
            self.calls += 1
            step_id = "write-first" if self.calls == 1 else "write-retry"
            return ExecutionPlan("write", "write file", (
                PlanStep(step_id, "write file", ToolCall(
                    "workspace.write_file", {"path": "timeout.txt", "content": "payload"}
                )),
            ))

    async def slow_write(_input, _context):
        slow_write.calls += 1
        await asyncio.sleep(0)
        slow_write.committed = True
        await asyncio.sleep(1)
        return {"written": True}
    slow_write.calls = 0
    slow_write.committed = False

    tool = SofiaTool("workspace.write_file", "Write file", {
        "type": "object",
        "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
        "required": ["path", "content"],
        "additionalProperties": False,
    }, slow_write)
    planner = RetryPlanner()
    result = asyncio.run(SofiaBrain(
        planner=planner,
        gateway=RegistryToolGateway(
            registry=ToolRegistry([tool]), policy=ExecutionPolicy(), approval=Approval(),
        ),
        limits=BrainLimits(max_replans=1, tool_timeout_seconds=0.01),
    ).run("write output"))
    assert not result.completed
    assert result.observations[0]["error"]["category"] == "timeout"
    assert "outcome may be uncertain" in result.observations[0]["error"]["message"]
    assert "Repeated side-effecting tool attempt blocked" in result.summary
    assert slow_write.committed
    assert slow_write.calls == 1
    assert planner.calls == 2


def test_brain_cancellation_interrupts_planner_and_emits_cancelled_state() -> None:
    class SlowPlanner:
        async def plan(self, _task, *, available_tools):
            SlowPlanner.started.set()
            try:
                await asyncio.sleep(10)
            finally:
                SlowPlanner.stopped.set()
    SlowPlanner.started = asyncio.Event()
    SlowPlanner.stopped = asyncio.Event()

    async def read(_input, _context):
        return "unused"
    tool = SofiaTool("workspace.read_file", "Read", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, read)
    events = []
    async def on_event(event):
        events.append(event["state"])

    async def scenario():
        cancelled = asyncio.Event()
        brain = SofiaBrain(
            planner=SlowPlanner(),
            gateway=RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy()),
            on_event=on_event,
        )
        task = asyncio.create_task(brain.run("task", cancelled=cancelled))
        await SlowPlanner.started.wait()
        cancelled.set()
        result = await task
        assert result.state.value == "cancelled"
        assert not result.completed
        assert SlowPlanner.stopped.is_set()
        assert events[-1] == "cancelled"

    asyncio.run(scenario())


def test_brain_cancellation_interrupts_recovery_planner() -> None:
    from sofia_runtime.brain import BrainLimits

    class RecoveringPlanner:
        def __init__(self):
            self.calls = 0
            self.recovery_started = asyncio.Event()
            self.recovery_stopped = asyncio.Event()

        async def plan(self, task, *, available_tools):
            self.calls += 1
            if self.calls == 1:
                return ExecutionPlan("initial", "will fail", (
                    PlanStep("first", "read", ToolCall("workspace.read_file", {})),
                ))
            self.recovery_started.set()
            try:
                await asyncio.sleep(10)
            finally:
                self.recovery_stopped.set()

    async def fail(_input, _context):
        raise RuntimeError("trigger recovery")

    tool = SofiaTool("workspace.read_file", "Read", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, fail)
    planner = RecoveringPlanner()
    brain = SofiaBrain(
        planner=planner,
        gateway=RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy()),
        limits=BrainLimits(max_replans=1),
    )

    async def scenario():
        cancelled = asyncio.Event()
        task = asyncio.create_task(brain.run("task", cancelled=cancelled))
        await planner.recovery_started.wait()
        cancelled.set()
        result = await task
        assert result.state.value == "cancelled"
        assert planner.recovery_stopped.is_set()

    asyncio.run(scenario())



def test_brain_does_not_mark_empty_recovery_plan_as_completed_after_tool_failure() -> None:
    from sofia_runtime.brain import BrainLimits

    class EmptyRecoveryPlanner:
        def __init__(self):
            self.calls = 0

        async def plan(self, task, *, available_tools):
            self.calls += 1
            if self.calls == 1:
                return ExecutionPlan("initial", "attempt read", (
                    PlanStep("read-1", "read file", ToolCall("workspace.read_file", {"path": "README.md"})),
                ))
            return ExecutionPlan("empty", "no safe recovery", ())

    async def fail(_input, _context):
        raise RuntimeError("read failed")

    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, fail)
    planner = EmptyRecoveryPlanner()
    result = asyncio.run(SofiaBrain(
        planner=planner,
        gateway=RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy()),
        limits=BrainLimits(max_replans=1),
    ).run("inspect README"))
    assert not result.completed
    assert result.state.value == "failed"
    assert "empty plan after a tool failure" in result.summary
    assert planner.calls == 2


def test_brain_rejects_invalid_execution_budgets() -> None:
    import pytest
    from sofia_runtime.brain import BrainLimits

    with pytest.raises(ValueError, match="timeouts must be positive"):
        BrainLimits(timeout_seconds=0)
    with pytest.raises(ValueError, match="max_replans"):
        BrainLimits(max_replans=6)
    with pytest.raises(ValueError, match="limits must be positive"):
        BrainLimits(max_tool_calls=0)


def test_brain_emits_redacted_tool_call_lifecycle_events() -> None:
    async def read(_input, _context):
        return {"content": "ok"}

    tool = SofiaTool("workspace.read_file", "Read file", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, read)
    events = []

    async def on_event(event):
        events.append(event)

    brain = SofiaBrain(
        planner=Planner(),
        gateway=RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy()),
        on_event=on_event,
    )
    result = asyncio.run(brain.run("inspect README", run_id="lifecycle-run"))
    assert result.completed
    calls = [event for event in events if event.get("type") == "tool.call"]
    assert [event["status"] for event in calls] == [
        "prepared", "started", "succeeded",
        "prepared", "started", "succeeded",
    ]
    for event in calls:
        assert event["run_id"] == "lifecycle-run"
        assert len(event["action_hash"]) == 64
        assert event["idempotency_key"] == event["call_id"]
        assert "input" not in event
        assert "content" not in event
