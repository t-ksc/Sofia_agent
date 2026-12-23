import asyncio

import pytest

from sofia_runtime.skills import (
    InMemorySkillsPlatform, SkillContext, SkillDefinition, SkillPackage,
    SkillPolicyError, VerifiedSkillRegistry,
)


def test_skills_platform_register_list_and_remove() -> None:
    platform = InMemorySkillsPlatform()
    package = SkillPackage(
        SkillDefinition("skill.read", "Read", "core", "Read-only skill", status="verified"),
        "builtin", "1.0.0",
    )
    platform.register(package)
    assert platform.get("skill.read") == package
    assert platform.list("builtin") == [package]
    assert platform.remove("skill.read")
    assert not platform.remove("skill.read")


def test_unverified_skills_cannot_be_registered() -> None:
    registry = VerifiedSkillRegistry()
    async def handler(_input, _context):
        return "no"
    with pytest.raises(SkillPolicyError, match="verified"):
        registry.register(SkillDefinition("draft", "Draft", "test", "not verified"), handler)


@pytest.mark.asyncio
async def test_verified_skill_executes_and_emits_trace() -> None:
    registry = VerifiedSkillRegistry()
    async def handler(value, _context):
        return {"result": value}
    registry.register(
        SkillDefinition("skill.echo", "Echo", "test", "Echo input", status="verified"),
        handler,
    )
    events = []
    result = await registry.execute(
        "skill.echo", "hello",
        SkillContext("user-1", asyncio.Event(), emit_trace=events.append),
    )
    assert result == {"result": "hello"}
    assert [event["type"] for event in events] == ["skill.started", "skill.completed"]


@pytest.mark.asyncio
async def test_privileged_skill_fails_closed_without_approval() -> None:
    registry = VerifiedSkillRegistry()
    async def handler(_value, _context):
        return "executed"
    registry.register(
        SkillDefinition(
            "skill.admin", "Admin", "system", "Privileged", risk="privileged",
            status="verified",
        ), handler,
    )
    with pytest.raises(SkillPolicyError) as error:
        await registry.execute(
            "skill.admin", None, SkillContext("user-1", asyncio.Event())
        )
    assert error.value.code == "APPROVAL_REQUIRED"


@pytest.mark.asyncio
async def test_privileged_skill_requires_positive_trusted_approval() -> None:
    async def verifier(**kwargs):
        return kwargs == {
            "skill_id": "skill.admin", "principal_id": "user-1", "request_id": "approval-1"
        }
    registry = VerifiedSkillRegistry(verifier)
    async def handler(_value, _context):
        return "executed"
    registry.register(
        SkillDefinition(
            "skill.admin", "Admin", "system", "Privileged", risk="privileged",
            status="verified",
        ), handler,
    )
    result = await registry.execute(
        "skill.admin", None,
        SkillContext("user-1", asyncio.Event(), approval_request_id="approval-1"),
    )
    assert result == "executed"


@pytest.mark.asyncio
async def test_skill_timeout_is_bounded() -> None:
    registry = VerifiedSkillRegistry()
    async def handler(_value, _context):
        await asyncio.sleep(0.1)
    registry.register(
        SkillDefinition("skill.slow", "Slow", "test", "Slow", status="verified"),
        handler,
    )
    with pytest.raises(SkillPolicyError) as error:
        await registry.execute(
            "skill.slow", None, SkillContext("user-1", asyncio.Event()), timeout_seconds=0.01
        )
    assert error.value.code == "TIMEOUT"
