"""Owner-scoped definitions and durable persistence for Universal Agent Armies.

This module manages definitions only. It does not grant tools or execute agents;
execution remains behind Sofia Brain, DurableWorker, and RegistryToolGateway.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator


class ArmyAgent(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    id: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1, max_length=160)
    role: str = Field(min_length=1, max_length=100)
    objective: str = Field(min_length=1, max_length=2000)
    capability_labels: list[str] = Field(default_factory=list, max_length=64)
    depends_on_agent_ids: list[str] = Field(default_factory=list, max_length=64)
    model_profile: str = Field(default="default", min_length=1, max_length=100)

    @model_validator(mode="after")
    def validate_capabilities(self) -> "ArmyAgent":
        if any(not item.strip() or len(item) > 100 for item in self.capability_labels):
            raise ValueError("capability labels must be non-empty and at most 100 characters")
        if len(set(self.capability_labels)) != len(self.capability_labels):
            raise ValueError("capability labels must be unique")
        return self


class ArmyDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    id: str = Field(min_length=1, max_length=100)
    name: str = Field(min_length=1, max_length=160)
    description: str = Field(default="", max_length=4000)
    commander_agent_id: str = Field(min_length=1, max_length=100)
    agents: list[ArmyAgent] = Field(min_length=1, max_length=64)
    child_army_ids: list[str] = Field(default_factory=list, max_length=32)
    max_concurrency: int = Field(default=4, ge=1, le=64)
    budget_units: int = Field(default=1000, ge=1, le=1_000_000)

    @model_validator(mode="after")
    def validate_membership(self) -> "ArmyDefinition":
        ids = [agent.id for agent in self.agents]
        if len(set(ids)) != len(ids):
            raise ValueError("agent IDs must be unique within an army")
        if self.commander_agent_id not in ids:
            raise ValueError("commander_agent_id must identify an agent in this army")
        by_agent = {agent.id: agent for agent in self.agents}
        for agent in self.agents:
            dependencies = agent.depends_on_agent_ids
            if len(set(dependencies)) != len(dependencies):
                raise ValueError("agent dependencies must be unique")
            if agent.id in dependencies:
                raise ValueError("an agent cannot depend on itself")
            if any(dependency not in by_agent for dependency in dependencies):
                raise ValueError("agent dependencies must reference agents in the same army")
            if agent.id == self.commander_agent_id and dependencies:
                raise ValueError("the commander cannot depend on another agent")
        completed = {self.commander_agent_id}
        remaining = {agent.id for agent in self.agents if agent.id != self.commander_agent_id}
        while remaining:
            ready = [
                agent.id for agent in self.agents
                if agent.id in remaining
                and set(agent.depends_on_agent_ids).issubset(completed)
            ]
            if not ready:
                raise ValueError("agent dependency cycle detected")
            for agent_id in ready:
                remaining.remove(agent_id)
                completed.add(agent_id)
        if len(set(self.child_army_ids)) != len(self.child_army_ids):
            raise ValueError("child_army_ids must be unique")
        if self.id in self.child_army_ids:
            raise ValueError("an army cannot contain itself")
        if any(not child.strip() or len(child) > 100 for child in self.child_army_ids):
            raise ValueError("child army IDs must be non-empty and at most 100 characters")
        return self


def build_agent_allocation(
    steps: list[dict[str, Any]],
    task_type: str,
    *,
    max_agents: int = 16,
    metrics: list[dict[str, Any]] | None = None,
    min_attempts: int = 3,
) -> dict[str, Any]:
    """Select declared-capability specialists using sufficiently observed outcomes as a tie-breaker."""
    if not isinstance(task_type, str) or not task_type.strip() or len(task_type) > 100:
        raise ValueError("task_type must be a non-empty string of at most 100 characters")
    if not 2 <= max_agents <= 64:
        raise ValueError("max_agents must be between 2 and 64")
    if not 1 <= min_attempts <= 100:
        raise ValueError("min_attempts must be between 1 and 100")
    if not steps:
        raise ValueError("execution plan has no agents")

    requested = " ".join(task_type.casefold().split())
    commander = steps[0]
    selected = [commander]
    metric_by_key = {
        (item.get("army_id"), item.get("agent_id")): item
        for item in (metrics or [])
        if isinstance(item, dict)
        and isinstance(item.get("army_id"), str)
        and isinstance(item.get("agent_id"), str)
    }
    matched: list[dict[str, Any]] = []
    for position, step in enumerate(steps[1:]):
        labels = step.get("capability_labels", [])
        if not isinstance(labels, list):
            continue
        if not any(
            isinstance(label, str)
            and " ".join(label.casefold().split()) == requested
            for label in labels
        ):
            continue
        observed = metric_by_key.get((step.get("army_id"), step.get("agent_id")), {})
        attempts = observed.get("attempts", 0)
        if not isinstance(attempts, int) or isinstance(attempts, bool) or attempts < 0:
            attempts = 0
        evidence = attempts >= min_attempts
        rate = observed.get("completion_rate", 0.0)
        duration = observed.get("average_duration_ms", 0)
        if not isinstance(rate, (int, float)) or isinstance(rate, bool) or not 0 <= rate <= 1:
            rate = 0.0
        if not isinstance(duration, int) or isinstance(duration, bool) or duration < 0:
            duration = 0
        matched.append({
            "step": step,
            "position": position,
            "attempts": attempts,
            "has_evidence": evidence,
            "completion_rate": float(rate),
            "average_duration_ms": duration,
        })
    if not matched:
        raise ValueError(f"no agent declares the requested capability: {task_type.strip()}")
    matched.sort(key=lambda item: (
        not item["has_evidence"],
        -item["completion_rate"] if item["has_evidence"] else 0,
        item["average_duration_ms"] if item["has_evidence"] else 0,
        -item["attempts"] if item["has_evidence"] else 0,
        item["position"],
    ))
    capacity = max_agents - 1
    step_by_key = {
        (step.get("army_id"), step.get("agent_id")): step
        for step in steps
        if isinstance(step.get("agent_id"), str)
    }
    chosen: list[dict[str, Any]] = []
    selected_keys: set[tuple[Any, Any]] = {
        (commander.get("army_id"), commander.get("agent_id"))
    }
    required_dependencies: set[tuple[Any, Any]] = set()

    def dependency_closure(step: dict[str, Any]) -> set[tuple[Any, Any]]:
        pending = [
            (step.get("army_id"), dependency)
            for dependency in step.get("depends_on_agent_ids", [])
        ]
        closure: set[tuple[Any, Any]] = set()
        while pending:
            key = pending.pop()
            if key in selected_keys or key in closure:
                continue
            dependency_step = step_by_key.get(key)
            if dependency_step is None:
                raise ValueError("agent allocation references a missing dependency")
            closure.add(key)
            pending.extend(
                (dependency_step.get("army_id"), dependency)
                for dependency in dependency_step.get("depends_on_agent_ids", [])
            )
        return closure

    for item in matched:
        step = item["step"]
        key = (step.get("army_id"), step.get("agent_id"))
        if key in selected_keys:
            chosen.append(item)
            continue
        closure = dependency_closure(step)
        additions = closure | {key}
        if len(selected_keys | additions) - 1 > capacity:
            continue
        selected_keys.update(additions)
        required_dependencies.update(closure)
        chosen.append(item)

    selected = [
        step for step in steps
        if (step.get("army_id"), step.get("agent_id")) in selected_keys
    ]
    return {
        "task_type": task_type.strip(),
        "steps": selected,
        "selected_agent_ids": [step["agent_id"] for step in selected],
        "selected_agents": [{"army_id": step.get("army_id"), "agent_id": step["agent_id"]} for step in selected],
        "required_dependency_agents": [{"army_id": step.get("army_id"), "agent_id": step["agent_id"]} for step in selected if (step.get("army_id"), step.get("agent_id")) in required_dependencies],
        "matched_agent_count": len(matched),
        "selected_specialist_count": len(selected) - 1,
        "omitted_specialist_count": len(matched) - len(chosen),
        "max_agents": max_agents,
        "commander_retained": True,
        "selection_policy": "exact_declared_capability_then_observed_performance",
        "performance_minimum_attempts": min_attempts,
        "selected_specialists": [
            {
                "army_id": item["step"]["army_id"],
                "agent_id": item["step"]["agent_id"],
                "observed_attempts": item["attempts"],
                "performance_used": item["has_evidence"],
            }
            for item in chosen
        ],
        "automatic_permission_changes": False,
        "advisory_only": False,
    }


class ArmyConflictError(RuntimeError):
    """Raised when an optimistic version check fails."""


class ArmyNotFoundError(KeyError):
    """Raised when an army is absent or belongs to another owner."""


def build_execution_plan(
    root_army_id: str,
    definitions: dict[str, ArmyDefinition],
    *,
    max_agents: int = 256,
    max_budget_units: int = 1_000_000,
) -> dict[str, Any]:
    """Build a bounded deterministic plan without executing agents or granting tools."""
    if not root_army_id.strip():
        raise ValueError("root_army_id is required")
    if not 1 <= max_agents <= 4096:
        raise ValueError("max_agents must be between 1 and 4096")
    if not 1 <= max_budget_units <= 100_000_000:
        raise ValueError("max_budget_units must be between 1 and 100000000")
    if root_army_id not in definitions:
        raise ValueError(f"unknown root army: {root_army_id}")

    steps: list[dict[str, Any]] = []
    total_budget = 0
    visited: set[str] = set()
    active: set[str] = set()
    stack: list[tuple[str, bool]] = [(root_army_id, False)]
    while stack:
        army_id, exiting = stack.pop()
        if exiting:
            active.discard(army_id)
            visited.add(army_id)
            continue
        if army_id in active:
            raise ValueError(f"nested army cycle detected at {army_id}")
        if army_id in visited:
            continue
        army = definitions.get(army_id)
        if army is None:
            raise ValueError(f"unknown child army: {army_id}")
        total_budget += army.budget_units
        if total_budget > max_budget_units:
            raise ValueError("expanded army budget exceeds execution plan limit")

        by_id = {agent.id: agent for agent in army.agents}
        ordered = [by_id[army.commander_agent_id]]
        completed_agents = {army.commander_agent_id}
        remaining_agents = {agent.id for agent in army.agents if agent.id != army.commander_agent_id}
        while remaining_agents:
            ready = [
                agent for agent in army.agents
                if agent.id in remaining_agents
                and set(agent.depends_on_agent_ids).issubset(completed_agents)
            ]
            if not ready:
                raise ValueError(f"agent dependency cycle detected in army {army.id}")
            for agent in ready:
                ordered.append(agent)
                remaining_agents.remove(agent.id)
                completed_agents.add(agent.id)
        for agent in ordered:
            if len(steps) >= max_agents:
                raise ValueError("expanded army exceeds execution plan agent limit")
            steps.append({
                "army_id": army.id, "agent_id": agent.id, "name": agent.name,
                "role": agent.role, "objective": agent.objective,
                "capability_labels": list(agent.capability_labels),
                "model_profile": agent.model_profile,
                "depends_on_agent_ids": list(agent.depends_on_agent_ids),
            })
        active.add(army_id)
        stack.append((army_id, True))
        for child_id in reversed(army.child_army_ids):
            if child_id in active:
                raise ValueError(f"nested army cycle detected at {child_id}")
            if child_id not in visited:
                stack.append((child_id, False))

    return {
        "root_army_id": root_army_id, "steps": steps,
        "agent_count": len(steps), "army_count": len(visited),
        "budget_units": total_budget,
        "max_concurrency": definitions[root_army_id].max_concurrency,
    }


class SQLiteArmyStore:
    """Single-host SQLite repository with owner scoping and optimistic updates."""

    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute(
                """CREATE TABLE IF NOT EXISTS sofia_armies (
                    owner_id TEXT NOT NULL,
                    army_id TEXT NOT NULL,
                    version INTEGER NOT NULL,
                    definition_json TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    archived_at REAL,
                    PRIMARY KEY(owner_id, army_id)
                )"""
            )
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_armies_owner_active "
                "ON sofia_armies(owner_id, archived_at, updated_at)"
            )

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    @staticmethod
    def _record(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["army_id"],
            "version": row["version"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "definition": ArmyDefinition.model_validate_json(row["definition_json"]),
        }

    @staticmethod
    def _validate_graph(definitions: dict[str, ArmyDefinition]) -> None:
        for army in definitions.values():
            for child_id in army.child_army_ids:
                if child_id not in definitions:
                    raise ValueError(f"unknown child army: {child_id}")

        # Iterative three-colour DFS avoids recursion limits for nested user armies.
        marks: dict[str, int] = {}
        for start in definitions:
            if marks.get(start, 0) == 2:
                continue
            stack: list[tuple[str, bool]] = [(start, False)]
            while stack:
                current, exiting = stack.pop()
                if exiting:
                    marks[current] = 2
                    continue
                mark = marks.get(current, 0)
                if mark == 1:
                    raise ValueError(f"nested army cycle detected at {current}")
                if mark == 2:
                    continue
                marks[current] = 1
                stack.append((current, True))
                for child in reversed(definitions[current].child_army_ids):
                    child_mark = marks.get(child, 0)
                    if child_mark == 1:
                        raise ValueError(f"nested army cycle detected at {child}")
                    if child_mark == 0:
                        stack.append((child, False))

    async def create(self, owner_id: str, definition: ArmyDefinition) -> dict[str, Any]:
        if not owner_id.strip():
            raise ValueError("owner_id is required")
        now = time.time()
        payload = definition.model_dump_json()

        def write() -> dict[str, Any]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                rows = db.execute(
                    "SELECT army_id,definition_json FROM sofia_armies "
                    "WHERE owner_id=? AND archived_at IS NULL",
                    (owner_id,),
                ).fetchall()
                definitions = {
                    row["army_id"]: ArmyDefinition.model_validate_json(row["definition_json"])
                    for row in rows
                }
                if definition.id in definitions:
                    raise ArmyConflictError(f"army already exists: {definition.id}")
                definitions[definition.id] = definition
                self._validate_graph(definitions)
                db.execute(
                    """INSERT INTO sofia_armies
                       (owner_id,army_id,version,definition_json,created_at,updated_at)
                       VALUES(?,?,1,?,?,?)""",
                    (owner_id, definition.id, payload, now, now),
                )
                db.commit()
                row = db.execute(
                    "SELECT * FROM sofia_armies WHERE owner_id=? AND army_id=?",
                    (owner_id, definition.id),
                ).fetchone()
                return self._record(row)
        return await asyncio.to_thread(write)

    async def get(self, owner_id: str, army_id: str) -> dict[str, Any]:
        def read() -> dict[str, Any]:
            with self._connect() as db:
                row = db.execute(
                    "SELECT * FROM sofia_armies WHERE owner_id=? AND army_id=? AND archived_at IS NULL",
                    (owner_id, army_id),
                ).fetchone()
            if row is None:
                raise ArmyNotFoundError(army_id)
            return self._record(row)
        return await asyncio.to_thread(read)

    async def list(self, owner_id: str, *, limit: int = 100) -> list[dict[str, Any]]:
        if not owner_id.strip():
            raise ValueError("owner_id is required")
        if limit < 1:
            raise ValueError("limit must be positive")
        bounded = min(limit, 200)

        def read() -> list[dict[str, Any]]:
            with self._connect() as db:
                rows = db.execute(
                    "SELECT * FROM sofia_armies WHERE owner_id=? AND archived_at IS NULL "
                    "ORDER BY updated_at DESC,army_id LIMIT ?",
                    (owner_id, bounded),
                ).fetchall()
            return [self._record(row) for row in rows]
        return await asyncio.to_thread(read)

    async def update(
        self, owner_id: str, army_id: str, *, expected_version: int,
        definition: ArmyDefinition,
    ) -> dict[str, Any]:
        if not owner_id.strip() or expected_version < 1:
            raise ValueError("owner_id and a positive expected_version are required")
        if definition.id != army_id:
            raise ValueError("definition ID cannot be changed")
        now = time.time()
        payload = definition.model_dump_json()

        def write() -> dict[str, Any]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                rows = db.execute(
                    "SELECT army_id,definition_json FROM sofia_armies "
                    "WHERE owner_id=? AND archived_at IS NULL",
                    (owner_id,),
                ).fetchall()
                definitions = {
                    row["army_id"]: ArmyDefinition.model_validate_json(row["definition_json"])
                    for row in rows
                }
                if army_id not in definitions:
                    raise ArmyNotFoundError(army_id)
                definitions[army_id] = definition
                self._validate_graph(definitions)
                cursor = db.execute(
                    """UPDATE sofia_armies SET definition_json=?,version=version+1,updated_at=?
                       WHERE owner_id=? AND army_id=? AND version=? AND archived_at IS NULL""",
                    (payload, now, owner_id, army_id, expected_version),
                )
                if cursor.rowcount != 1:
                    raise ArmyConflictError("army version changed; reload before updating")
                db.commit()
                row = db.execute(
                    "SELECT * FROM sofia_armies WHERE owner_id=? AND army_id=?",
                    (owner_id, army_id),
                ).fetchone()
                return self._record(row)
        return await asyncio.to_thread(write)

    async def archive(self, owner_id: str, army_id: str, *, expected_version: int) -> bool:
        if not owner_id.strip() or expected_version < 1:
            raise ValueError("owner_id and a positive expected_version are required")
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT version FROM sofia_armies WHERE owner_id=? AND army_id=? AND archived_at IS NULL",
                    (owner_id, army_id),
                ).fetchone()
                if row is None:
                    raise ArmyNotFoundError(army_id)
                if row["version"] != expected_version:
                    raise ArmyConflictError("army version changed; reload before archiving")
                rows = db.execute(
                    "SELECT army_id,definition_json FROM sofia_armies "
                    "WHERE owner_id=? AND archived_at IS NULL AND army_id<>?",
                    (owner_id, army_id),
                ).fetchall()
                for other in rows:
                    definition = ArmyDefinition.model_validate_json(other["definition_json"])
                    if army_id in definition.child_army_ids:
                        raise ValueError("cannot archive an army referenced by a parent army")
                cursor = db.execute(
                    """UPDATE sofia_armies SET archived_at=?,updated_at=?,version=version+1
                       WHERE owner_id=? AND army_id=? AND version=? AND archived_at IS NULL""",
                    (now, now, owner_id, army_id, expected_version),
                )
                if cursor.rowcount != 1:
                    raise ArmyConflictError("army version changed; reload before archiving")
                db.commit()
                return True
        return await asyncio.to_thread(write)
