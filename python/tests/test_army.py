import asyncio

import pytest
from pydantic import ValidationError

from sofia_runtime.army import (
    ArmyAgent,
    ArmyConflictError,
    ArmyDefinition,
    ArmyNotFoundError,
    SQLiteArmyStore,
    SQLiteArmyTaskStore,
    build_execution_plan,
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


def test_execution_plan_orders_commander_and_expands_children_deterministically():
    parent = ArmyDefinition(
        id="parent", name="Parent", commander_agent_id="lead",
        agents=[
            ArmyAgent(id="worker", name="Worker", role="builder", objective="Build"),
            ArmyAgent(id="lead", name="Lead", role="commander", objective="Coordinate"),
        ],
        child_army_ids=["child"],
    )
    child = definition("child")
    plan = build_execution_plan("parent", {"parent": parent, "child": child})
    assert [(s["army_id"], s["agent_id"]) for s in plan["steps"]] == [
        ("parent", "lead"), ("parent", "worker"), ("child", "lead"),
    ]
    assert plan["agent_count"] == 3
    assert plan["army_count"] == 2
    assert plan["budget_units"] == parent.budget_units + child.budget_units


def test_execution_plan_enforces_expansion_and_budget_limits():
    army = definition("army")
    with pytest.raises(ValueError, match="agent limit"):
        build_execution_plan("army", {"army": army}, max_agents=0)
    with pytest.raises(ValueError, match="budget"):
        build_execution_plan("army", {"army": army}, max_budget_units=1)


def test_execution_plan_rejects_missing_child_and_cycles():
    parent = definition("parent", children=["missing"])
    with pytest.raises(ValueError, match="unknown child"):
        build_execution_plan("parent", {"parent": parent})
    cyclic = definition("cycle", children=["cycle"])
    with pytest.raises(ValueError, match="cycle"):
        build_execution_plan("cycle", {"cycle": cyclic})



def test_execution_plan_preserves_nested_army_limits_and_hierarchy():
    grandchild = definition("grandchild")
    grandchild.max_concurrency = 2
    grandchild.budget_units = 300

    child = definition("child", children=["grandchild"])
    child.max_concurrency = 3
    child.budget_units = 400

    parent = definition("parent", children=["child"])
    parent.max_concurrency = 5
    parent.budget_units = 500

    plan = build_execution_plan(
        "parent",
        {"parent": parent, "child": child, "grandchild": grandchild},
    )

    assert plan["max_concurrency"] == 5  # backward-compatible root limit
    assert plan["army_limits"] == {
        "parent": {"max_concurrency": 5, "budget_units": 500, "depth": 0},
        "child": {"max_concurrency": 3, "budget_units": 400, "depth": 1},
        "grandchild": {"max_concurrency": 2, "budget_units": 300, "depth": 2},
    }
    assert [
        (step["army_id"], step["parent_army_id"], step["depth"])
        for step in plan["steps"]
    ] == [
        ("parent", None, 0),
        ("child", "parent", 1),
        ("grandchild", "child", 2),
    ]

