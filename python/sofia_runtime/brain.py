"""A deterministic, bounded execution engine for model-produced Sofia plans.

Model reasoning is injected through a protocol; the runtime never executes a model's
tool request outside RegistryToolGateway.
"""
from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Any, Awaitable, Callable, Protocol, Sequence
from urllib.parse import urlsplit, urlunsplit

from .security import ToolEffect, effective_tool_effects
from .tools import RegistryToolGateway, ToolContext


def _canonical_browser_url(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = urlsplit(value)
        scheme = parsed.scheme.lower()
        if scheme not in {"http", "https"} or not parsed.hostname:
            return None
        port = parsed.port
        host = parsed.hostname.lower()
        netloc = host if port is None or (scheme, port) in {("http", 80), ("https", 443)} else f"{host}:{port}"
        return urlunsplit((scheme, netloc, parsed.path or "/", parsed.query, ""))
    except ValueError:
        return None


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
                        # Browser operations are stateful even when classified as
                        # read/network: navigation and page actions must not be replayed
                        # blindly after a lost acknowledgement.
                        read_only_browser_tools = {
                            "browser.observe", "browser.screenshot", "browser.profile.list",
                        }
                        is_browser_stateful = (
                            step.call.tool.startswith("browser.") and
                            step.call.tool not in read_only_browser_tools
                        )
                        is_side_effecting = is_browser_stateful or any(
                            effect in effects for effect in (
                                ToolEffect.WRITE, ToolEffect.SHELL, ToolEffect.NETWORK, ToolEffect.BROWSER, ToolEffect.DESTRUCTIVE,
                            )
                        )
                        effect_key = json.dumps(
                            {"tool": step.call.tool, "input": step.call.input},
                            sort_keys=True, separators=(",", ":"), default=str,
                        )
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
                        try:
                            async with asyncio.timeout(self.limits.tool_timeout_seconds):
                                result = await self.gateway.execute(step.call.tool, step.call.input, context)
                            observation = {
                                "step_id": step.id, "tool": step.call.tool, "ok": result.ok,
                                "evidence_id": result.evidence_id, "data": result.data, "error": result.error,
                                "outcome": result.outcome, "replan_count": replans,
                            }
                        except TimeoutError:
                            # The tool may have committed an external side effect before timing out.
                            # Keep its fingerprint reserved and expose an uncertain outcome to recovery.
                            observation = {
                                "step_id": step.id, "tool": step.call.tool, "ok": False,
                                "evidence_id": None, "data": None,
                                "error": {
                                    "category": "timeout",
                                    "message": f"Tool timed out after {self.limits.tool_timeout_seconds} seconds; outcome may be uncertain",
                                },
                                "outcome": "uncertain" if is_side_effecting else "safe_to_retry",
                                "replan_count": replans,
                            }
                        # The gateway converts adapter exceptions into ok=False.
                        # Reconcile browser navigation through a separate read-only
                        # observation; accept only an exact normalized destination match.
                        if (not observation["ok"] and observation.get("outcome") != "not_started" and
                                step.call.tool in {"browser.goto", "browser.navigate"}):
                            page_id = step.call.input.get("page_id", step.call.input.get("pageId"))
                            target_url = _canonical_browser_url(step.call.input.get("url"))
                            if isinstance(page_id, str) and target_url is not None:
                                try:
                                    observed = await self.gateway.execute(
                                        "browser.observe", {"page_id": page_id}, context,
                                    )
                                    observed_url = _canonical_browser_url(
                                        observed.data.get("url") if observed.ok and isinstance(observed.data, dict) else None
                                    )
                                    if observed.ok and observed.evidence_id and observed_url == target_url:
                                        observation = {
                                            "step_id": step.id, "tool": step.call.tool, "ok": True,
                                            "evidence_id": observed.evidence_id,
                                            "data": {"url": observed_url, "reconciled_after_uncertain_navigation": True},
                                            "reconciled": True, "replan_count": replans,
                                        }
                                except Exception:
                                    # Without trustworthy evidence the navigation remains
                                    # failed and its fingerprint stays reserved.
                                    pass
                        observations.append(observation)
                        if not observation["ok"] and observation.get("outcome") in {"not_started", "safe_to_retry"}:
                            # The gateway proved this was rejected before tool execution;
                            # it is safe to release the attempt reservation for replanning.
                            attempted_effects.discard(effect_key)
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
