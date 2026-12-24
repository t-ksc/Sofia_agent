"""Owner-scoped definitions and durable persistence for Universal Agent Armies.

This module manages definitions only. It does not grant tools or execute agents;
execution remains behind Sofia Brain, DurableWorker, and RegistryToolGateway.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
import uuid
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
        if len(set(self.child_army_ids)) != len(self.child_army_ids):
            raise ValueError("child_army_ids must be unique")
        if self.id in self.child_army_ids:
            raise ValueError("an army cannot contain itself")
        if any(not child.strip() or len(child) > 100 for child in self.child_army_ids):
            raise ValueError("child army IDs must be non-empty and at most 100 characters")
        return self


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
    army_limits: dict[str, dict[str, int]] = {}
    stack: list[tuple[str, bool, str | None, int]] = [(root_army_id, False, None, 0)]
    while stack:
        army_id, exiting, parent_army_id, depth = stack.pop()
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
        army_limits[army_id] = {
            "max_concurrency": army.max_concurrency,
            "budget_units": army.budget_units,
            "depth": depth,
        }
        if total_budget > max_budget_units:
            raise ValueError("expanded army budget exceeds execution plan limit")

        by_id = {agent.id: agent for agent in army.agents}
        ordered = [by_id[army.commander_agent_id]]
        ordered.extend(agent for agent in army.agents if agent.id != army.commander_agent_id)
        for agent in ordered:
            if len(steps) >= max_agents:
                raise ValueError("expanded army exceeds execution plan agent limit")
            steps.append({
                "army_id": army.id, "parent_army_id": parent_army_id,
                "depth": depth, "agent_id": agent.id, "name": agent.name,
                "role": agent.role, "objective": agent.objective,
                "capability_labels": list(agent.capability_labels),
                "model_profile": agent.model_profile,
            })
        active.add(army_id)
        stack.append((army_id, True, parent_army_id, depth))
        for child_id in reversed(army.child_army_ids):
            if child_id in active:
                raise ValueError(f"nested army cycle detected at {child_id}")
            if child_id not in visited:
                stack.append((child_id, False, army_id, depth + 1))

    return {
        "root_army_id": root_army_id, "steps": steps,
        "agent_count": len(steps), "army_count": len(visited),
        "budget_units": total_budget,
        "max_concurrency": definitions[root_army_id].max_concurrency,
        "army_limits": army_limits,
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



class SQLiteArmyTaskStore:
    """Owner-scoped durable task queue with idempotent enqueue and lease recovery.

    The queue stores intent/state only. Workers must execute tasks through the
    existing Brain and RegistryToolGateway; this class never invokes tools.
    """

    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(database, timeout=15) as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute(
                """CREATE TABLE IF NOT EXISTS sofia_army_tasks (
                    task_id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    army_id TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN
                        ('queued','running','completed','failed','cancelled')),
                    attempts INTEGER NOT NULL DEFAULT 0,
                    worker_id TEXT,
                    lease_expires_at REAL,
                    result_json TEXT,
                    error TEXT,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    UNIQUE(owner_id, idempotency_key)
                )"""
            )
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_army_tasks_claim "
                "ON sofia_army_tasks(owner_id,status,lease_expires_at,created_at)"
            )

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA busy_timeout=15000")
        return db

    @staticmethod
    def _task_record(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "task_id": row["task_id"], "army_id": row["army_id"],
            "idempotency_key": row["idempotency_key"],
            "payload": json.loads(row["payload_json"]), "status": row["status"],
            "attempts": row["attempts"], "worker_id": row["worker_id"],
            "lease_expires_at": row["lease_expires_at"],
            "result": json.loads(row["result_json"]) if row["result_json"] else None,
            "error": row["error"], "created_at": row["created_at"],
            "updated_at": row["updated_at"],
        }

    async def enqueue(
        self, owner_id: str, army_id: str, payload: dict[str, Any],
        *, idempotency_key: str,
    ) -> dict[str, Any]:
        if not owner_id.strip() or not army_id.strip() or not idempotency_key.strip():
            raise ValueError("owner_id, army_id and idempotency_key are required")
        if not isinstance(payload, dict):
            raise ValueError("task payload must be an object")
        encoded = json.dumps(payload, separators=(",", ":"), sort_keys=True)
        if len(encoded.encode("utf-8")) > 65536:
            raise ValueError("task payload exceeds 65536 bytes")
        now = time.time()

        def write() -> dict[str, Any]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                army = db.execute(
                    "SELECT 1 FROM sofia_armies WHERE owner_id=? AND army_id=? AND archived_at IS NULL",
                    (owner_id, army_id),
                ).fetchone()
                if army is None:
                    raise ArmyNotFoundError(army_id)
                existing = db.execute(
                    "SELECT * FROM sofia_army_tasks WHERE owner_id=? AND idempotency_key=?",
                    (owner_id, idempotency_key),
                ).fetchone()
                if existing:
                    if existing["army_id"] != army_id or existing["payload_json"] != encoded:
                        raise ArmyConflictError("idempotency key already used for a different task")
                    db.commit()
                    return self._task_record(existing)
                task_id = str(uuid.uuid4())
                db.execute(
                    """INSERT INTO sofia_army_tasks
                    (task_id,owner_id,army_id,idempotency_key,payload_json,status,created_at,updated_at)
                    VALUES(?,?,?,?,?,'queued',?,?)""",
                    (task_id, owner_id, army_id, idempotency_key, encoded, now, now),
                )
                row = db.execute(
                    "SELECT * FROM sofia_army_tasks WHERE task_id=?", (task_id,)
                ).fetchone()
                db.commit()
                return self._task_record(row)
        return await asyncio.to_thread(write)

    async def claim(
        self, owner_id: str, worker_id: str, *, lease_seconds: int = 60,
    ) -> dict[str, Any] | None:
        if not owner_id.strip() or not worker_id.strip():
            raise ValueError("owner_id and worker_id are required")
        if not 5 <= lease_seconds <= 3600:
            raise ValueError("lease_seconds must be between 5 and 3600")
        now = time.time()

        def write() -> dict[str, Any] | None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    """SELECT * FROM sofia_army_tasks
                    WHERE owner_id=? AND (status='queued' OR
                        (status='running' AND lease_expires_at<=?))
                    ORDER BY created_at,task_id LIMIT 1""",
                    (owner_id, now),
                ).fetchone()
                if row is None:
                    db.commit()
                    return None
                cursor = db.execute(
                    """UPDATE sofia_army_tasks SET status='running',worker_id=?,
                    lease_expires_at=?,attempts=attempts+1,updated_at=?
                    WHERE task_id=? AND owner_id=? AND
                    (status='queued' OR (status='running' AND lease_expires_at<=?))""",
                    (worker_id, now + lease_seconds, now, row["task_id"], owner_id, now),
                )
                if cursor.rowcount != 1:
                    db.rollback()
                    return None
                claimed = db.execute(
                    "SELECT * FROM sofia_army_tasks WHERE task_id=?", (row["task_id"],)
                ).fetchone()
                db.commit()
                return self._task_record(claimed)
        return await asyncio.to_thread(write)

    async def heartbeat(
        self, owner_id: str, task_id: str, worker_id: str, *, lease_seconds: int = 60,
    ) -> bool:
        if not 5 <= lease_seconds <= 3600:
            raise ValueError("lease_seconds must be between 5 and 3600")
        now = time.time()
        def write() -> bool:
            with self._connect() as db:
                cursor = db.execute(
                    """UPDATE sofia_army_tasks SET lease_expires_at=?,updated_at=?
                    WHERE owner_id=? AND task_id=? AND worker_id=? AND status='running'
                    AND lease_expires_at>?""",
                    (now + lease_seconds, now, owner_id, task_id, worker_id, now),
                )
                return cursor.rowcount == 1
        return await asyncio.to_thread(write)

    async def finish(
        self, owner_id: str, task_id: str, worker_id: str, *,
        result: dict[str, Any] | None = None, error: str | None = None,
    ) -> dict[str, Any]:
        if (result is None) == (error is None):
            raise ValueError("provide exactly one of result or error")
        encoded = json.dumps(result, separators=(",", ":"), sort_keys=True) if result is not None else None
        now = time.time()
        status = "completed" if error is None else "failed"
        def write() -> dict[str, Any]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                cursor = db.execute(
                    """UPDATE sofia_army_tasks SET status=?,result_json=?,error=?,
                    worker_id=NULL,lease_expires_at=NULL,updated_at=?
                    WHERE owner_id=? AND task_id=? AND worker_id=? AND status='running'
                    AND lease_expires_at>?""",
                    (status, encoded, error[:4000] if error else None, now,
                     owner_id, task_id, worker_id, now),
                )
                if cursor.rowcount != 1:
                    raise ArmyConflictError("task lease is missing, expired, or owned by another worker")
                row = db.execute(
                    "SELECT * FROM sofia_army_tasks WHERE owner_id=? AND task_id=?",
                    (owner_id, task_id),
                ).fetchone()
                db.commit()
                return self._task_record(row)
        return await asyncio.to_thread(write)

    async def get(self, owner_id: str, task_id: str) -> dict[str, Any]:
        def read() -> dict[str, Any]:
            with self._connect() as db:
                row = db.execute(
                    "SELECT * FROM sofia_army_tasks WHERE owner_id=? AND task_id=?",
                    (owner_id, task_id),
                ).fetchone()
            if row is None:
                raise ArmyNotFoundError(task_id)
            return self._task_record(row)
        return await asyncio.to_thread(read)
