import asyncio

import pytest
from pydantic import ValidationError

from sofia_runtime.army import (
    ArmyAgent,
    ArmyConflictError,
    ArmyDefinition,
    ArmyNotFoundError,
    SQLiteArmyStore,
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
            ArmyAgent(id="worker", name="Worker", role="builder", objective="Build", model_profile="research"),
            ArmyAgent(id="lead", name="Lead", role="commander", objective="Coordinate"),
        ],
        child_army_ids=["child"],
        max_concurrency=3,
    )
    child = definition("child")
    plan = build_execution_plan("parent", {"parent": parent, "child": child})
    assert [(s["army_id"], s["agent_id"]) for s in plan["steps"]] == [
        ("parent", "lead"), ("parent", "worker"), ("child", "lead"),
    ]
    assert plan["agent_count"] == 3
    assert plan["army_count"] == 2
    assert plan["budget_units"] == parent.budget_units + child.budget_units
    assert plan["max_concurrency"] == 3
    assert plan["steps"][1]["model_profile"] == "research"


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



def test_capability_matching_uses_declared_labels_and_performance_only_as_tiebreaker():
    from sofia_runtime.army_metrics import build_capability_matches

    agents = [
        {"id": "first", "name": "First", "role": "analyst", "capability_labels": ["research"]},
        {"id": "second", "name": "Second", "role": "researcher", "capability_labels": ["research"]},
        {"id": "unknown", "name": "Unknown", "role": "generalist", "capability_labels": ["writing"]},
        {"id": "legacy", "name": "Legacy", "role": "generalist"},
    ]
    metrics = [
        {"agent_id": "first", "attempts": 2, "completion_rate": 1.0, "average_duration_ms": 1},
        {"agent_id": "second", "attempts": 5, "completion_rate": 0.8, "average_duration_ms": 100},
    ]
    result = build_capability_matches(agents, " Research ", metrics)
    assert [item["agent_id"] for item in result["matches"]] == ["second", "first"]
    assert result["matches"][0]["performance_tiebreaker"]["completion_rate"] == 0.8
    assert result["matches"][1]["performance_tiebreaker"] is None
    assert result["agents_without_declared_capabilities"] == ["legacy"]
    assert result["no_match"] is False
    assert result["advisory_only"] is True
    assert result["execution_order_changed"] is False
    assert all(item["agent_id"] != "unknown" for item in result["matches"])


def test_capability_matching_is_exact_and_handles_no_match():
    from sofia_runtime.army_metrics import build_capability_matches

    result = build_capability_matches([
        {"id": "agent", "capability_labels": ["data-analysis"]},
    ], "analysis")
    assert result["matches"] == []
    assert result["no_match"] is True



def test_dynamic_agent_allocation_keeps_commander_and_selects_only_matching_capabilities():
    from sofia_runtime.army import build_agent_allocation

    steps = [
        {"army_id": "root", "agent_id": "lead", "capability_labels": ["planning"]},
        {"army_id": "root", "agent_id": "analyst", "capability_labels": ["research"]},
        {"army_id": "child", "agent_id": "writer", "capability_labels": ["writing"]},
        {"army_id": "child", "agent_id": "researcher", "capability_labels": [" Research "]},
    ]
    result = build_agent_allocation(steps, "research", max_agents=2)
    assert result["selected_agent_ids"] == ["lead", "analyst"]
    assert result["matched_agent_count"] == 2
    assert result["selected_specialist_count"] == 1
    assert result["omitted_specialist_count"] == 1
    assert result["commander_retained"] is True
    assert result["automatic_permission_changes"] is False


def test_dynamic_agent_allocation_rejects_no_match_and_invalid_limits():
    from sofia_runtime.army import build_agent_allocation

    with pytest.raises(ValueError, match="no agent declares"):
        build_agent_allocation([
            {"agent_id": "lead", "capability_labels": []},
            {"agent_id": "writer", "capability_labels": ["writing"]},
        ], "research")
    with pytest.raises(ValueError, match="max_agents"):
        build_agent_allocation([
            {"agent_id": "lead", "capability_labels": []},
            {"agent_id": "analyst", "capability_labels": ["research"]},
        ], "research", max_agents=0)



def test_dynamic_agent_allocation_uses_observed_performance_only_after_minimum_evidence():
    from sofia_runtime.army import build_agent_allocation

    steps = [
        {"army_id": "root", "agent_id": "lead", "capability_labels": ["planning"]},
        {"army_id": "root", "agent_id": "first", "capability_labels": ["research"]},
        {"army_id": "child", "agent_id": "second", "capability_labels": ["research"]},
        {"army_id": "child", "agent_id": "new", "capability_labels": ["research"]},
    ]
    metrics = [
        {"army_id": "root", "agent_id": "first", "attempts": 8, "completion_rate": 0.75, "average_duration_ms": 80},
        {"army_id": "child", "agent_id": "second", "attempts": 5, "completion_rate": 1.0, "average_duration_ms": 120},
        {"army_id": "child", "agent_id": "new", "attempts": 2, "completion_rate": 1.0, "average_duration_ms": 1},
    ]
    result = build_agent_allocation(steps, "research", max_agents=3, metrics=metrics)
    assert result["selected_agent_ids"] == ["lead", "second", "first"]
    assert result["selected_specialists"][0]["performance_used"] is True
    assert result["performance_minimum_attempts"] == 3
    assert result["omitted_specialist_count"] == 1


def test_dynamic_agent_allocation_is_stable_without_metrics_and_scopes_duplicate_ids_by_army():
    from sofia_runtime.army import build_agent_allocation

    steps = [
        {"army_id": "root", "agent_id": "lead", "capability_labels": ["planning"]},
        {"army_id": "root", "agent_id": "same", "capability_labels": ["research"]},
        {"army_id": "child", "agent_id": "same", "capability_labels": ["research"]},
    ]
    result = build_agent_allocation(steps, "research", max_agents=3)
    assert result["selected_agent_ids"] == ["lead", "same", "same"]
    assert [item["performance_used"] for item in result["selected_specialists"]] == [False, False]



def test_agent_dependencies_validate_and_order_topologically():
    lead = ArmyAgent(id="lead", name="Lead", role="commander", objective="Coordinate")
    writer = ArmyAgent(
        id="writer", name="Writer", role="writer", objective="Write report",
        depends_on_agent_ids=["analyst"],
    )
    analyst = ArmyAgent(id="analyst", name="Analyst", role="analyst", objective="Analyze")
    army = ArmyDefinition(
        id="workflow", name="Workflow", commander_agent_id="lead",
        agents=[lead, writer, analyst],
    )
    plan = build_execution_plan("workflow", {"workflow": army})
    assert [step["agent_id"] for step in plan["steps"]] == ["lead", "analyst", "writer"]
    assert plan["steps"][2]["depends_on_agent_ids"] == ["analyst"]


def test_agent_dependencies_reject_missing_self_and_cyclic_references():
    lead = ArmyAgent(id="lead", name="Lead", role="commander", objective="Coordinate")
    with pytest.raises(ValidationError, match="same army"):
        ArmyDefinition(
            id="missing", name="Missing", commander_agent_id="lead",
            agents=[lead, ArmyAgent(
                id="worker", name="Worker", role="worker", objective="Work",
                depends_on_agent_ids=["absent"],
            )],
        )
    with pytest.raises(ValidationError, match="self"):
        ArmyDefinition(
            id="self", name="Self", commander_agent_id="lead",
            agents=[lead, ArmyAgent(
                id="worker", name="Worker", role="worker", objective="Work",
                depends_on_agent_ids=["worker"],
            )],
        )
    with pytest.raises(ValidationError, match="cycle"):
        ArmyDefinition(
            id="cycle", name="Cycle", commander_agent_id="lead",
            agents=[
                lead,
                ArmyAgent(id="a", name="A", role="worker", objective="A", depends_on_agent_ids=["b"]),
                ArmyAgent(id="b", name="B", role="worker", objective="B", depends_on_agent_ids=["a"]),
            ],
        )


def test_agent_allocation_keeps_dependency_closure_and_execution_order():
    from sofia_runtime.army import build_agent_allocation

    steps = [
        {"army_id": "root", "agent_id": "lead", "capability_labels": ["planning"], "depends_on_agent_ids": []},
        {"army_id": "root", "agent_id": "analyst", "capability_labels": ["analysis"], "depends_on_agent_ids": []},
        {"army_id": "root", "agent_id": "writer", "capability_labels": ["writing"], "depends_on_agent_ids": ["analyst"]},
    ]
    result = build_agent_allocation(steps, "writing", max_agents=3)
    assert result["selected_agent_ids"] == ["lead", "analyst", "writer"]
    assert result["required_dependency_agents"] == [{"army_id": "root", "agent_id": "analyst"}]
    assert [step["agent_id"] for step in result["steps"]] == ["lead", "analyst", "writer"]



def test_army_metrics_migrate_supervision_phase_and_exclude_it_from_execution_evidence(tmp_path):
    import sqlite3

    from sofia_runtime.army_metrics import SQLiteArmyMetricsStore

    database = str(tmp_path / "legacy-metrics.sqlite3")
    with sqlite3.connect(database) as db:
        db.execute("""CREATE TABLE sofia_army_agent_metrics (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id TEXT NOT NULL,
            army_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            phase TEXT NOT NULL CHECK(phase IN ('execution','rework')),
            status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled')),
            duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
            created_at REAL NOT NULL
        )""")
        db.execute(
            """INSERT INTO sofia_army_agent_metrics
               (owner_id,army_id,agent_id,phase,status,duration_ms,created_at)
               VALUES('owner','army','lead','execution','completed',100,1.0)"""
        )

    metrics = SQLiteArmyMetricsStore(database)

    async def scenario():
        await metrics.record(
            owner_id="owner", army_id="army", agent_id="lead",
            phase="supervision", status="completed", duration_ms=50,
        )
        return await metrics.summary(owner_id="owner", army_id="army")

    rows = asyncio.run(scenario())
    assert rows == [{
        "agent_id": "lead",
        "attempts": 1,
        "completed": 1,
        "failed": 0,
        "cancelled": 0,
        "rework_attempts": 0,
        "supervision_attempts": 1,
        "completion_rate": 1.0,
        "average_duration_ms": 100,
        "last_execution_at": rows[0]["last_execution_at"],
        "evidence": "observed execution outcomes; not a measure of semantic accuracy",
    }]
