"""A deterministic, bounded execution engine for model-produced Sofia plans.

Model reasoning is injected through a protocol; the runtime never executes a model's
tool request outside RegistryToolGateway.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Awaitable, Callable, Protocol, Sequence

from .tools import RegistryToolGateway, ToolContext


class BrainState(StrEnum):
    IDLE = "idle"
    UNDERSTANDING = "understanding"
    PLANNING = "planning"
    EXECUTING = "executing"
    VERIFYING = "verifying"
    WAITING_APPROVAL = "waiting_approval"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


@dataclass(frozen=True, slots=True)
class ToolCall:
    tool: str
    input: dict[str, Any]


@dataclass(frozen=True, slots=True)
class PlanStep:
    id: str
    objective: str
    call: ToolCall
    dependencies: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ExecutionPlan:
    strategy: str
    reason: str
    steps: tuple[PlanStep, ...]


@dataclass(frozen=True, slots=True)
class BrainLimits:
    max_steps: int = 12
    max_tool_calls: int = 48
    timeout_seconds: float = 900.0


class Planner(Protocol):
    async def plan(self, task: str, *, available_tools: Sequence[dict[str, Any]]) -> ExecutionPlan: ...


@dataclass(frozen=True, slots=True)
class VerificationResult:
    passed: bool
    summary: str
    evidence: tuple[str, ...] = ()


class PlanVerifier(Protocol):
    async def verify(self, task: str, plan: ExecutionPlan,
                     observations: Sequence[dict[str, Any]]) -> VerificationResult: ...


@dataclass(slots=True)
class BrainRunResult:
    run_id: str
    state: BrainState
    completed: bool
    summary: str
    observations: list[dict[str, Any]] = field(default_factory=list)
    verified: bool = False
    verification: dict[str, Any] | None = None


class SofiaBrain:
    def __init__(self, *, planner: Planner, gateway: RegistryToolGateway,
                 limits: BrainLimits = BrainLimits(),
                 verifier: PlanVerifier | None = None,
                 on_event: Callable[[dict[str, Any]], Awaitable[None]] | None = None) -> None:
        self.planner, self.gateway, self.limits = planner, gateway, limits
        self.verifier, self.on_event = verifier, on_event

    async def run(self, task: str, *, principal_id: str | None = None,
                  run_id: str | None = None, cancelled: asyncio.Event | None = None) -> BrainRunResult:
        import uuid
        rid = run_id or str(uuid.uuid4())
        cancellation = cancelled or asyncio.Event()
        observations: list[dict[str, Any]] = []
        state = BrainState.UNDERSTANDING
        async def emit(next_state: BrainState, **fields: Any) -> None:
            nonlocal state
            state = next_state
            if self.on_event:
                await self.on_event({"type": "brain.state", "run_id": rid, "state": state.value, **fields})
        try:
            async with asyncio.timeout(self.limits.timeout_seconds):
                if not task.strip():
                    raise ValueError("Task must not be empty")
                await emit(BrainState.PLANNING)
                plan = await self.planner.plan(task, available_tools=self.gateway.list_tools())
                if len(plan.steps) > min(self.limits.max_steps, self.gateway.policy.max_steps):
                    raise ValueError("Agent step limit exceeded")
                known: set[str] = set()
                calls = 0
                await emit(BrainState.EXECUTING, strategy=plan.strategy)
                context = ToolContext(runtime=self.gateway.runtime, principal_id=principal_id, run_id=rid,
                                      cancelled=cancellation)
                for step in plan.steps:
                    if cancellation.is_set():
                        raise asyncio.CancelledError("Brain run cancelled")
                    if step.id in known:
                        raise ValueError(f"Duplicate plan step id: {step.id}")
                    missing = set(step.dependencies) - known
                    if missing:
                        raise ValueError(f"Plan dependency not satisfied for {step.id}: {sorted(missing)}")
                    calls += 1
                    if calls > self.limits.max_tool_calls:
                        raise ValueError("Agent tool-call limit exceeded")
                    result = await self.gateway.execute(step.call.tool, step.call.input, context)
                    observations.append({
                        "step_id": step.id, "tool": step.call.tool, "ok": result.ok,
                        "evidence_id": result.evidence_id, "data": result.data, "error": result.error,
                    })
                    if not result.ok:
                        await emit(BrainState.FAILED, step_id=step.id)
                        return BrainRunResult(rid, BrainState.FAILED, False,
                                              f"Step {step.id} failed: {result.error}", observations)
                    known.add(step.id)
                await emit(BrainState.VERIFYING)
                verification: dict[str, Any] | None = None
                verified = False
                if self.verifier is not None:
                    verdict = await self.verifier.verify(task, plan, observations)
                    verification = {
                        "passed": verdict.passed,
                        "summary": verdict.summary,
                        "evidence": list(verdict.evidence),
                    }
                    if not verdict.passed:
                        await emit(BrainState.FAILED, failure="verification_failed")
                        return BrainRunResult(
                            rid, BrainState.FAILED, False,
                            f"Verification failed: {verdict.summary}", observations,
                            False, verification,
                        )
                    verified = True
                # Without a verifier, tool success is completed but explicitly unverified.
                await emit(BrainState.COMPLETED, verified=verified)
                return BrainRunResult(
                    rid, BrainState.COMPLETED, True, plan.reason, observations,
                    verified, verification,
                )
        except asyncio.CancelledError:
            await emit(BrainState.CANCELLED)
            return BrainRunResult(rid, BrainState.CANCELLED, False, "Run cancelled", observations)
        except TimeoutError:
            await emit(BrainState.FAILED, failure="timeout")
            return BrainRunResult(rid, BrainState.FAILED, False, "Run timed out", observations)
        except Exception as exc:
            await emit(BrainState.FAILED, failure=type(exc).__name__)
            return BrainRunResult(rid, BrainState.FAILED, False, str(exc), observations)
