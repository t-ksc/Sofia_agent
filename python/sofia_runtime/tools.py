"""Sofia tool contracts, registry, validation, approvals, and audited execution."""
from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import uuid
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Mapping, Protocol, Sequence

from .security import ExecutionPolicy, ToolEffect, assert_tool_allowed, effective_tool_effects
from .capabilities import CapabilityPolicy, Decision, Effect


@dataclass(slots=True)
class ToolContext:
    runtime: Any
    principal_id: str | None = None
    capability_scope: str = "default"
    run_id: str = ""
    cancelled: asyncio.Event = field(default_factory=asyncio.Event)


@dataclass(slots=True)
class SofiaTool:
    name: str
    description: str
    input_schema: Mapping[str, Any]
    execute: Callable[[dict[str, Any], ToolContext], Awaitable[Any]]
    effects: tuple[ToolEffect, ...] | None = None


class ToolRegistry:
    """Exact-name registry with the historical browser.navigate compatibility alias."""
    def __init__(self, tools: Sequence[SofiaTool]) -> None:
        self._tools: dict[str, SofiaTool] = {}
        for tool in tools:
            if not tool.name or tool.name in self._tools:
                raise ValueError(f"Duplicate or empty tool name: {tool.name!r}")
            self._tools[tool.name] = tool

    def get(self, name: str) -> SofiaTool | None:
        return self._tools.get(name) or (
            self._tools.get("browser.goto") if name == "browser.navigate" else None
        )

    def list(self) -> list[SofiaTool]:
        result = list(self._tools.values())
        goto = self._tools.get("browser.goto")
        if goto and "browser.navigate" not in self._tools:
            result.append(SofiaTool(
                name="browser.navigate",
                description="Compatibility alias for browser.goto. Navigate an existing browser page.",
                input_schema=goto.input_schema,
                execute=goto.execute,
                effects=goto.effects,
            ))
        return result


def validate_tool_input(schema: Mapping[str, Any], value: Any, path: str = "$") -> None:
    """Validate the JSON-Schema subset used by Sofia tools; reject unknown object keys."""
    expected = schema.get("type")
    if expected == "object":
        if not isinstance(value, dict):
            raise ValueError(f"Invalid tool input at {path}: expected object")
        required = schema.get("required", [])
        properties = schema.get("properties", {})
        for key in required:
            if key not in value:
                raise ValueError(f"Invalid tool input at {path}.{key}: required")
        if schema.get("additionalProperties", False) is False:
            unknown = set(value) - set(properties)
            if unknown:
                raise ValueError(f"Invalid tool input at {path}: unexpected keys {sorted(unknown)}")
        for key, item in value.items():
            if key in properties:
                validate_tool_input(properties[key], item, f"{path}.{key}")
    elif expected == "string":
        if not isinstance(value, str):
            raise ValueError(f"Invalid tool input at {path}: expected string")
        if "minLength" in schema and len(value) < schema["minLength"]:
            raise ValueError(f"Invalid tool input at {path}: string too short")
        if "maxLength" in schema and len(value) > schema["maxLength"]:
            raise ValueError(f"Invalid tool input at {path}: string too long")
        if "enum" in schema and value not in schema["enum"]:
            raise ValueError(f"Invalid tool input at {path}: unsupported value")
    elif expected == "boolean" and not isinstance(value, bool):
        raise ValueError(f"Invalid tool input at {path}: expected boolean")
    elif expected == "integer" and (not isinstance(value, int) or isinstance(value, bool)):
        raise ValueError(f"Invalid tool input at {path}: expected integer")
    elif expected == "number" and (not isinstance(value, (int, float)) or isinstance(value, bool)):
        raise ValueError(f"Invalid tool input at {path}: expected number")
    elif expected == "array":
        if not isinstance(value, list):
            raise ValueError(f"Invalid tool input at {path}: expected array")
        for index, item in enumerate(value):
            validate_tool_input(schema.get("items", {}), item, f"{path}[{index}]")


class ApprovalHandler(Protocol):
    async def request(self, *, principal_id: str | None, tool: str, input_hash: str,
                      effects: tuple[ToolEffect, ...]) -> bool: ...


class AuditSink(Protocol):
    async def record(self, event: Mapping[str, Any]) -> None: ...


@dataclass(slots=True)
class ToolResult:
    ok: bool
    data: Any
    evidence_id: str
    error: Mapping[str, str] | None = None


class RegistryToolGateway:
    """One mandatory policy boundary for every Brain tool call."""
    def __init__(self, *, registry: ToolRegistry, policy: ExecutionPolicy,
                 runtime: Any = None, approval: ApprovalHandler | None = None,
                 audit: AuditSink | None = None,
                 capability_policy: CapabilityPolicy | None = None,
                 capability_policy_provider: Callable[[], Awaitable[CapabilityPolicy]] | None = None,
                 approval_timeout_seconds: float = 60.0) -> None:
        if approval_timeout_seconds <= 0:
            raise ValueError("approval_timeout_seconds must be positive")
        self.registry, self.policy, self.runtime = registry, policy, runtime
        self.approval, self.audit = approval, audit
        self.capability_policy = capability_policy
        self.capability_policy_provider = capability_policy_provider
        self.approval_timeout_seconds = approval_timeout_seconds

    def list_tools(self) -> list[dict[str, Any]]:
        return [{"name": t.name, "description": t.description,
                 "effects": [e.value for e in effective_tool_effects(t.name, t.effects)]}
                for t in self.registry.list()]

    async def execute(self, name: str, raw_input: Mapping[str, Any], context: ToolContext) -> ToolResult:
        evidence_id = str(uuid.uuid4())
        tool = self.registry.get(name)
        if tool is None:
            return ToolResult(False, None, evidence_id, {"category": "tool_error", "message": f"Unknown tool: {name}"})
        effects = effective_tool_effects(name, tool.effects)
        try:
            if context.cancelled.is_set():
                raise asyncio.CancelledError("Tool execution cancelled")
            permission = self.policy.permissions.get(name)
            capability_decision = None
            active_capability_policy = self.capability_policy
            if self.capability_policy_provider is not None:
                active_capability_policy = await self.capability_policy_provider()
            if active_capability_policy is None:
                permission = assert_tool_allowed(self.policy, name, effects)
            else:
                if permission is not None and permission.allow is False:
                    raise PermissionError(f"Tool execution is explicitly denied: {name}")
                if context.principal_id is None:
                    raise PermissionError("A principal is required for capability-based execution")
                capability_effects = set()
                if ToolEffect.DESTRUCTIVE in effects:
                    capability_effects.add(Effect.DESTRUCTIVE)
                if ToolEffect.WRITE in effects or ToolEffect.SHELL in effects:
                    capability_effects.add(Effect.WRITE)
                if ToolEffect.BROWSER in effects or (
                    ToolEffect.NETWORK in effects and name not in {"browser.goto", "browser.navigate"}
                ):
                    capability_effects.add(Effect.EXTERNAL)
                if not capability_effects:
                    capability_effects.add(Effect.READ)
                decisions = [
                    active_capability_policy.authorize(
                        principal_id=context.principal_id, capability=name,
                        scope=context.capability_scope, effect=effect,
                    )
                    for effect in capability_effects
                ]
                if any(item.decision is Decision.DENY for item in decisions):
                    reason = next(item.reason for item in decisions if item.decision is Decision.DENY)
                    raise PermissionError(f"Capability denied for {name}: {reason}")
                capability_decision = (
                    Decision.REQUIRE_APPROVAL
                    if any(item.decision is Decision.REQUIRE_APPROVAL for item in decisions)
                    else Decision.ALLOW
                )
            frozen_input = copy.deepcopy(dict(raw_input))
            validate_tool_input(tool.input_schema, frozen_input)
            input_hash = hashlib.sha256(json.dumps(
                frozen_input, sort_keys=True, separators=(",", ":"), default=str
            ).encode()).hexdigest()
            requires_approval = (
                capability_decision is Decision.REQUIRE_APPROVAL
                or bool(permission and permission.require_approval)
                or ToolEffect.SHELL in effects
                if active_capability_policy is not None
                else bool(permission and permission.require_approval) or any(
                    e in effects for e in (ToolEffect.WRITE, ToolEffect.SHELL, ToolEffect.DESTRUCTIVE)
                )
            )
            if requires_approval:
                if self.approval is None:
                    raise PermissionError(f"Approval denied or unavailable for tool: {name}")
                approved = await self._request_approval(
                    principal_id=context.principal_id, tool=name,
                    input_hash=input_hash, effects=effects, cancelled=context.cancelled,
                )
                if not approved:
                    raise PermissionError(f"Approval denied or unavailable for tool: {name}")
            if context.cancelled.is_set():
                raise asyncio.CancelledError("Tool execution cancelled")
            execution_task = asyncio.create_task(tool.execute(frozen_input, ToolContext(
                runtime=self.runtime, principal_id=context.principal_id,
                run_id=context.run_id, capability_scope=context.capability_scope,
                cancelled=context.cancelled,
            )))
            cancellation_task = asyncio.create_task(context.cancelled.wait())
            try:
                done, _pending = await asyncio.wait(
                    (execution_task, cancellation_task),
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if cancellation_task in done and context.cancelled.is_set():
                    raise asyncio.CancelledError("Tool execution cancelled")
                result = execution_task.result()
            finally:
                for task in (execution_task, cancellation_task):
                    if not task.done():
                        task.cancel()
                await asyncio.gather(execution_task, cancellation_task, return_exceptions=True)
            await self._audit({"event": "tool.completed", "tool": name, "principal_id": context.principal_id,
                               "run_id": context.run_id, "evidence_id": evidence_id, "input_hash": input_hash,
                               "authorization": capability_decision.value if capability_decision else "legacy_policy"})
            return ToolResult(True, result, evidence_id)
        except asyncio.CancelledError:
            await self._audit({"event": "tool.cancelled", "tool": name, "principal_id": context.principal_id,
                               "run_id": context.run_id, "evidence_id": evidence_id})
            raise
        except TimeoutError as exc:
            await self._audit({"event": "tool.approval_timeout", "tool": name,
                               "principal_id": context.principal_id, "run_id": context.run_id,
                               "evidence_id": evidence_id})
            return ToolResult(False, None, evidence_id,
                              {"category": "approval_timeout", "message": str(exc)})
        except Exception as exc:
            await self._audit({"event": "tool.denied_or_failed", "tool": name, "principal_id": context.principal_id,
                               "run_id": context.run_id, "evidence_id": evidence_id,
                               "error": type(exc).__name__})
            category = "permission_error" if isinstance(exc, PermissionError) else "tool_error"
            return ToolResult(False, None, evidence_id, {"category": category, "message": str(exc)})

    async def _request_approval(self, *, principal_id: str | None, tool: str,
                               input_hash: str, effects: tuple[ToolEffect, ...],
                               cancelled: asyncio.Event) -> bool:
        if cancelled.is_set():
            raise asyncio.CancelledError("Approval wait cancelled")
        approval_task = asyncio.create_task(self.approval.request(
            principal_id=principal_id, tool=tool, input_hash=input_hash, effects=effects,
        ))
        cancellation_task = asyncio.create_task(cancelled.wait())
        try:
            done, _pending = await asyncio.wait(
                (approval_task, cancellation_task),
                timeout=self.approval_timeout_seconds,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if cancellation_task in done and cancelled.is_set():
                raise asyncio.CancelledError("Approval wait cancelled")
            if approval_task in done:
                return bool(approval_task.result())
            raise TimeoutError(f"Approval request timed out after {self.approval_timeout_seconds} seconds")
        finally:
            for task in (approval_task, cancellation_task):
                if not task.done():
                    task.cancel()
            await asyncio.gather(approval_task, cancellation_task, return_exceptions=True)

    async def _audit(self, event: Mapping[str, Any]) -> None:
        if self.audit is not None:
            await self.audit.record(event)
