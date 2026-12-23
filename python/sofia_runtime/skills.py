"""Verified skill catalog and guarded dispatcher for the Python runtime.

A skill handler is orchestration only: every external effect must use the
injected Tool Gateway. Catalog metadata never grants tool permissions.
"""
from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, Literal, Protocol

SkillRisk = Literal["read-only", "may-write", "privileged"]
SkillSource = Literal["builtin", "learned", "project", "custom", "marketplace"]
SkillStatus = Literal["planned", "implemented", "verified", "quarantined"]


@dataclass(frozen=True, slots=True)
class SkillDefinition:
    id: str
    name: str
    category: str
    description: str
    risk: SkillRisk = "read-only"
    status: SkillStatus = "planned"
    requires_approval: bool = False


@dataclass(frozen=True, slots=True)
class SkillPackage:
    definition: SkillDefinition
    source: SkillSource
    version: str
    publisher: str | None = None


class SkillsPlatform(Protocol):
    def register(self, package: SkillPackage) -> None: ...
    def get(self, skill_id: str) -> SkillPackage | None: ...
    def list(self, source: SkillSource | None = None) -> list[SkillPackage]: ...
    def remove(self, skill_id: str) -> bool: ...


class InMemorySkillsPlatform:
    def __init__(self) -> None:
        self._skills: dict[str, SkillPackage] = {}

    def register(self, package: SkillPackage) -> None:
        if not package.definition.id.strip() or not package.version.strip():
            raise ValueError("Skill ID and version are required")
        if package.definition.id in self._skills:
            raise ValueError(f"Skill already registered: {package.definition.id}")
        self._skills[package.definition.id] = package

    def get(self, skill_id: str) -> SkillPackage | None:
        return self._skills.get(skill_id)

    def list(self, source: SkillSource | None = None) -> list[SkillPackage]:
        return [p for p in self._skills.values() if source is None or p.source == source]

    def remove(self, skill_id: str) -> bool:
        return self._skills.pop(skill_id, None) is not None


@dataclass(frozen=True, slots=True)
class SkillContext:
    principal_id: str
    signal: asyncio.Event
    approval_request_id: str | None = None
    emit_trace: Callable[[dict[str, Any]], None] | None = None


SkillHandler = Callable[[Any, SkillContext], Awaitable[Any]]
ApprovalVerifier = Callable[..., Awaitable[bool]]


class SkillPolicyError(PermissionError):
    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


class VerifiedSkillRegistry:
    """Executes only registered verified handlers under bounded cancellation."""

    def __init__(self, verify_approval: ApprovalVerifier | None = None) -> None:
        self._handlers: dict[str, tuple[SkillDefinition, SkillHandler]] = {}
        self._verify_approval = verify_approval

    def register(self, definition: SkillDefinition, handler: SkillHandler) -> None:
        if definition.status != "verified":
            raise SkillPolicyError("Only verified skills may be registered", "SKILL_NOT_VERIFIED")
        if not definition.id.strip() or not callable(handler):
            raise ValueError("A non-empty skill ID and handler are required")
        if definition.id in self._handlers:
            raise ValueError(f"Skill handler already registered: {definition.id}")
        if definition.risk not in {"read-only", "may-write", "privileged"}:
            raise ValueError("Invalid skill risk")
        self._handlers[definition.id] = (definition, handler)

    def list(self) -> list[SkillDefinition]:
        return [item[0] for item in self._handlers.values()]

    async def execute(
        self, skill_id: str, input: Any, context: SkillContext, *, timeout_seconds: float = 30
    ) -> Any:
        registered = self._handlers.get(skill_id)
        if registered is None:
            raise SkillPolicyError("No verified handler registered", "SKILL_NOT_FOUND")
        definition, handler = registered
        if definition.status != "verified":
            raise SkillPolicyError("Skill is not verified", "SKILL_NOT_VERIFIED")
        if definition.requires_approval or definition.risk == "privileged":
            if not context.approval_request_id or not context.principal_id or not self._verify_approval:
                raise SkillPolicyError("Approval required", "APPROVAL_REQUIRED")
            try:
                approved = await self._verify_approval(
                    skill_id=skill_id,
                    principal_id=context.principal_id,
                    request_id=context.approval_request_id,
                )
            except Exception:
                approved = False
            if not approved:
                raise SkillPolicyError("Approval denied or unavailable", "APPROVAL_REQUIRED")
        if timeout_seconds <= 0 or timeout_seconds > 600:
            raise ValueError("timeout_seconds must be greater than 0 and at most 600")
        if context.signal.is_set():
            raise SkillPolicyError("Skill execution cancelled", "ABORTED")
        child_signal = asyncio.Event()
        execution = asyncio.create_task(handler(input, SkillContext(
            principal_id=context.principal_id,
            signal=child_signal,
            approval_request_id=context.approval_request_id,
            emit_trace=context.emit_trace,
        )))
        cancellation = asyncio.create_task(context.signal.wait())
        try:
            done, _pending = await asyncio.wait(
                {execution, cancellation},
                timeout=timeout_seconds,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if cancellation in done:
                child_signal.set()
                execution.cancel()
                await asyncio.gather(execution, return_exceptions=True)
                raise SkillPolicyError("Skill execution cancelled", "ABORTED")
            if execution not in done:
                child_signal.set()
                execution.cancel()
                await asyncio.gather(execution, return_exceptions=True)
                raise SkillPolicyError("Skill execution timed out", "TIMEOUT")
            result = await execution
            if context.emit_trace:
                context.emit_trace({"type": "skill.completed", "skill_id": skill_id})
            return result
        finally:
            cancellation.cancel()
            await asyncio.gather(cancellation, return_exceptions=True)
