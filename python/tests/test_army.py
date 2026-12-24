import asyncio

import pytest
from pydantic import ValidationError

from sofia_runtime.army import (
    ArmyAgent,
    ArmyConflictError,
    ArmyDefinition,
    ArmyNotFoundError,
    SQLiteArmyStore,
)


def definition(army_id: str, *, children=None, agent_id="lead"):
    agent = ArmyAgent(
        id=agent_id, name="Commander", role="orchestrator",
        objective="Coordinate assigned work", capability_labels=["planning"],
    )
    return ArmyDefinition(
        id=army_id, name=f"Army {army_id}", commander_agent_id=agent_id,
        agents=[agent], child_army_ids=children or [],
    )


def test_army_definitions_are_persisted_and_owner_scoped(tmp_path):
    async def scenario():
        store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        created = await store.create("owner-a", definition("army-a"))
        assert created["version"] == 1
        assert (await store.get("owner-a", "army-a"))["definition"].id == "army-a"
        assert await store.list("owner-b") == []
        with pytest.raises(ArmyNotFoundError):
            await store.get("owner-b", "army-a")
    asyncio.run(scenario())


def test_army_rejects_duplicate_agents_and_missing_commander():
    with pytest.raises(ValidationError):
        ArmyDefinition(
            id="army", name="Army", commander_agent_id="missing",
            agents=[ArmyAgent(
                id="agent", name="Agent", role="custom",
                objective="Do work",
            )],
        )
    agent = ArmyAgent(id="same", name="Agent", role="custom", objective="Do work")
    with pytest.raises(ValidationError):
        ArmyDefinition(
            id="army", name="Army", commander_agent_id="same",
            agents=[agent, agent],
        )


def test_nested_armies_require_existing_children_and_reject_cycles(tmp_path):
    async def scenario():
        store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await store.create("owner", definition("child"))
        await store.create("owner", definition("parent", children=["child"]))
        with pytest.raises(ValueError, match="cycle"):
            await store.update(
                "owner", "child", expected_version=1,
                definition=definition("child", children=["parent"]),
            )
        with pytest.raises(ValueError, match="unknown child"):
            await store.create("owner", definition("orphan", children=["missing"]))
    asyncio.run(scenario())


def test_army_updates_use_optimistic_versions_and_archive_safely(tmp_path):
    async def scenario():
        store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
        await store.create("owner", definition("child"))
        parent = await store.create("owner", definition("parent", children=["child"]))
        changed = definition("parent", children=["child"])
        changed.name = "Renamed"
        updated = await store.update(
            "owner", "parent", expected_version=parent["version"], definition=changed,
        )
        assert updated["version"] == 2
        with pytest.raises(ArmyConflictError):
            await store.update(
                "owner", "parent", expected_version=1, definition=changed,
            )
        with pytest.raises(ValueError, match="referenced"):
            await store.archive("owner", "child", expected_version=1)
        assert await store.archive("owner", "parent", expected_version=2)
        assert await store.archive("owner", "child", expected_version=1)
        with pytest.raises(ArmyNotFoundError):
            await store.get("owner", "parent")
    asyncio.run(scenario())
