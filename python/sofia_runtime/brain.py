"""A deterministic, bounded execution engine for model-produced Sofia plans.

Model reasoning is injected through a protocol; the runtime never executes a model's
tool request outside RegistryToolGateway.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Awaitable, Callable, Protocol, Sequence

from .security import ToolEffect, effective_tool_effects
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
    tool_timeout_seconds: float = 120.0
    max_replans: int = 2

    def __post_init__(self) -> None:
        if self.max_steps < 1 or self.max_tool_calls < 1:
            raise ValueError("Brain step and tool-call limits must be positive")
        if self.timeout_seconds <= 0 or self.tool_timeout_seconds <= 0:
            raise ValueError("Brain timeouts must be positive")
        if not 0 <= self.max_replans <= 5:
            raise ValueError("Brain max_replans must be between 0 and 5")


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


async def _await_or_cancel(awaitable: Awaitable[Any], cancelled: asyncio.Event) -> Any:
    """Race planner/verifier work against the run cancellation signal."""
    if cancelled.is_set():
        raise asyncio.CancelledError("Brain run cancelled")
    operation = asyncio.create_task(awaitable)
    cancellation = asyncio.create_task(cancelled.wait())
    try:
        done, _pending = await asyncio.wait(
            (operation, cancellation), return_when=asyncio.FIRST_COMPLETED,
        )
        if cancellation in done and cancelled.is_set():
            raise asyncio.CancelledError("Brain run cancelled")
        return operation.result()
    finally:
        for task in (operation, cancellation):
            if not task.done():
                task.cancel()
        await asyncio.gather(operation, cancellation, return_exceptions=True)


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

        async def emit_tool_call(
            *, call_id: str, step_id: str, tool: str, action_hash: str,
            status: str, side_effecting: bool, error_category: str | None = None,
            evidence_id: str | None = None,
        ) -> None:
            # Persist only identity, hashes and lifecycle metadata; never persist raw tool input.
            if self.on_event:
                await self.on_event({
                    "type": "tool.call",
                    "run_id": rid,
                    "call_id": call_id,
                    "step_id": step_id,
                    "tool": tool,
                    "action_hash": action_hash,
                    "idempotency_key": call_id,
                    "status": status,
                    "side_effecting": side_effecting,
                    "error_category": error_category,
                    "evidence_id": evidence_id,
                })
        try:
            async with asyncio.timeout(self.limits.timeout_seconds):
                if not task.strip():
                    raise ValueError("Task must not be empty")
                await emit(BrainState.PLANNING)
                available_tools = self.gateway.list_tools()
                plan = await _await_or_cancel(self.planner.plan(task, available_tools=available_tools), cancellation)
                known: set[str] = set()
                attempted_effects: set[str] = set()
                calls = 0
                replans = 0
                verification: dict[str, Any] | None = None
                verified = False
                context = ToolContext(runtime=self.gateway.runtime, principal_id=principal_id, run_id=rid,
                                      cancelled=cancellation)
                while True:
                    if not plan.steps and self.verifier is None:
                        await emit(BrainState.FAILED, failure="empty_plan")
                        return BrainRunResult(
                            rid, BrainState.FAILED, False,
                            "Planner returned an empty plan; task completion cannot be established",
                            observations,
                        )
                    if len(plan.steps) > min(self.limits.max_steps, self.gateway.policy.max_steps):
                        raise ValueError("Agent step limit exceeded")
                    await emit(BrainState.EXECUTING, strategy=plan.strategy, replan_count=replans)
                    failure: dict[str, Any] | None = None
                    for step in plan.steps:
                        if cancellation.is_set():
                            raise asyncio.CancelledError("Brain run cancelled")
                        if step.id in known:
                            raise ValueError(f"Duplicate plan step id across recovery attempts: {step.id}")
                        missing = set(step.dependencies) - known
                        if missing:
                            raise ValueError(f"Plan dependency not satisfied for {step.id}: {sorted(missing)}")
                        tool_definition = self.gateway.registry.get(step.call.tool)
                        effects = effective_tool_effects(
                            step.call.tool, tool_definition.effects if tool_definition else None,
                        )
                        is_side_effecting = any(
                            effect in effects for effect in (
                                ToolEffect.WRITE, ToolEffect.SHELL, ToolEffect.DESTRUCTIVE,
                            )
                        )
                        canonical_action = json.dumps(
                            {"tool": step.call.tool, "input": step.call.input},
                            sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str,
                        )
                        effect_key = canonical_action
                        action_hash = hashlib.sha256(canonical_action.encode("utf-8")).hexdigest()
                        call_identity = json.dumps(
                            [rid, replans, step.id, step.call.tool, action_hash],
                            separators=(",", ":"), ensure_ascii=False,
                        )
                        call_id = hashlib.sha256(call_identity.encode("utf-8")).hexdigest()
                        if is_side_effecting and effect_key in attempted_effects:
                            raise ValueError(
                                f"Repeated side-effecting tool attempt blocked within this run: {step.call.tool}"
                            )
                        calls += 1
                        if calls > self.limits.max_tool_calls:
                            raise ValueError("Agent tool-call limit exceeded")
                        # Reserve before execution: a tool may perform its side effect and then
                        # fail while returning/recording the result. Retrying would be unsafe.
                        if is_side_effecting:
                            attempted_effects.add(effect_key)
                        await emit_tool_call(
                            call_id=call_id, step_id=step.id, tool=step.call.tool,
                            action_hash=action_hash, status="prepared",
                            side_effecting=is_side_effecting,
                        )
                        await emit_tool_call(
                            call_id=call_id, step_id=step.id, tool=step.call.tool,
                            action_hash=action_hash, status="started",
                            side_effecting=is_side_effecting,
                        )
                        try:
                            async with asyncio.timeout(self.limits.tool_timeout_seconds):
                                result = await self.gateway.execute(step.call.tool, step.call.input, context)
                            await emit_tool_call(
                                call_id=call_id, step_id=step.id, tool=step.call.tool,
                                action_hash=action_hash,
                                status="succeeded" if result.ok else "failed",
                                side_effecting=is_side_effecting,
                                error_category=None if result.ok else "tool_error",
                                evidence_id=result.evidence_id,
                            )
                            observation = {
                                "step_id": step.id, "tool": step.call.tool, "ok": result.ok,
                                "evidence_id": result.evidence_id, "data": result.data, "error": result.error,
                                "replan_count": replans,
                            }
                        except TimeoutError:
                            # A timeout cannot establish whether an external side effect committed.
                            await emit_tool_call(
                                call_id=call_id, step_id=step.id, tool=step.call.tool,
                                action_hash=action_hash, status="unknown",
                                side_effecting=is_side_effecting, error_category="timeout",
                            )
                            observation = {
                                "step_id": step.id, "tool": step.call.tool, "ok": False,
                                "evidence_id": None, "data": None,
                                "error": {
                                    "category": "timeout",
                                    "message": f"Tool timed out after {self.limits.tool_timeout_seconds} seconds; outcome may be uncertain",
                                },
                                "replan_count": replans,
                            }
                        except asyncio.CancelledError:
                            await emit_tool_call(
                                call_id=call_id, step_id=step.id, tool=step.call.tool,
                                action_hash=action_hash, status="unknown",
                                side_effecting=is_side_effecting, error_category="cancelled",
                            )
                            raise
                        except Exception as exc:
                            await emit_tool_call(
                                call_id=call_id, step_id=step.id, tool=step.call.tool,
                                action_hash=action_hash, status="unknown",
                                side_effecting=is_side_effecting,
                                error_category=type(exc).__name__,
                            )
                            raise
                        observations.append(observation)
                        if not observation["ok"]:
                            failure = observation
                            break
                        known.add(step.id)
                    if failure is None:
                        if self.verifier is None:
                            break
                        await emit(BrainState.VERIFYING, replan_count=replans)
                        verdict = await _await_or_cancel(self.verifier.verify(task, plan, observations), cancellation)
                        verification = {
                            "passed": verdict.passed,
                            "summary": verdict.summary,
                            "evidence": list(verdict.evidence),
                        }
                        if verdict.passed:
                            verified = True
                            break
                        if replans >= max(0, min(self.limits.max_replans, 5)):
                            await emit(BrainState.FAILED, failure="verification_recovery_limit",
                                       replan_count=replans)
                            return BrainRunResult(
                                rid, BrainState.FAILED, False,
                                f"Verification failed after {replans} recovery replans: {verdict.summary}",
                                observations, False, verification,
                            )
                        replans += 1
                        await emit(BrainState.PLANNING, recovery=True, recovery_reason="verification_failed",
                                   replan_count=replans)
                        recovery_task = (
                            f"Original task:\\n{task}\\n\\n"
                            f"Verification recovery attempt {replans} of {self.limits.max_replans}. "
                            "The tools in the previous plan completed, but the verifier rejected the result. "
                            f"Verifier summary: {verdict.summary}. Evidence: "
                            f"{json.dumps(list(verdict.evidence), ensure_ascii=False)}. "
                            "Create only corrective follow-up steps needed to satisfy the original task. "
                            "Never repeat a completed step or repeat a side effect. Completed step IDs: "
                            f"{sorted(known)}. Completed observations: "
                            f"{json.dumps(observations, ensure_ascii=False, default=str)}. "
                            "If the task cannot safely be corrected with new steps, return an empty plan "
                            "and explain why in the reason. Use only tools in the supplied catalog; all "
                            "calls remain subject to normal authorization and approval."
                        )
                        plan = await _await_or_cancel(self.planner.plan(recovery_task, available_tools=available_tools), cancellation)
                        continue
                    if replans >= max(0, min(self.limits.max_replans, 5)):
                        await emit(BrainState.FAILED, step_id=failure["step_id"],
                                   replan_count=replans, failure="recovery_limit")
                        return BrainRunResult(
                            rid, BrainState.FAILED, False,
                            f"Step {failure['step_id']} failed after {replans} recovery replans: {failure['error']}",
                            observations,
                        )
                    replans += 1
                    await emit(BrainState.PLANNING, recovery=True, replan_count=replans,
                               failed_step=failure["step_id"])
                    recovery_task = (
                        f"Original task:\\n{task}\\n\\n"
                        f"Recovery attempt {replans} of {self.limits.max_replans}. "
                        "The previous plan encountered a tool failure. Create a revised plan that "
                        "continues from completed work. Do not repeat completed step IDs or repeat "
                        "completed side effects. You may depend on these completed step IDs: "
                        f"{sorted(known)}. Prior observations: "
                        f"{json.dumps(observations, ensure_ascii=False, default=str)}. "
                        f"Failed observation: {json.dumps(failure, ensure_ascii=False, default=str)}. "
                        "Use only tools in the supplied catalog; all calls remain subject to normal "
                        "authorization and approval."
                    )
                    plan = await _await_or_cancel(
                        self.planner.plan(recovery_task, available_tools=available_tools), cancellation,
                    )
                    if not plan.steps:
                        await emit(BrainState.FAILED, failure="empty_recovery_plan",
                                   failed_step=failure["step_id"], replan_count=replans)
                        return BrainRunResult(
                            rid, BrainState.FAILED, False,
                            "Recovery planner returned an empty plan after a tool failure; "
                            "the original task remains incomplete",
                            observations,
                        )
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
