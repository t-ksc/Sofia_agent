"""Owner-scoped durable identities and lifecycle state for Sofia agents."""
from __future__ import annotations

import asyncio
import sqlite3
import time
from pathlib import Path
from typing import Literal

AgentStatus = Literal["active", "paused", "revoked"]


class SQLiteAgentDirectory:
    """Persist owner-scoped agent identities and their team hierarchy."""

    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_agents (
                    owner_principal_id TEXT NOT NULL,
                    agent_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('active','paused','revoked')),
                    team_id TEXT,
                    parent_agent_id TEXT,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    last_heartbeat_at REAL,
                    PRIMARY KEY(owner_principal_id, agent_id)
                )
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(sofia_agents)")}
            if "team_id" not in columns:
                db.execute("ALTER TABLE sofia_agents ADD COLUMN team_id TEXT")
            if "parent_agent_id" not in columns:
                db.execute("ALTER TABLE sofia_agents ADD COLUMN parent_agent_id TEXT")
            if "last_heartbeat_at" not in columns:
                db.execute("ALTER TABLE sofia_agents ADD COLUMN last_heartbeat_at REAL")
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_agents_team ON sofia_agents(owner_principal_id, team_id)"
            )

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    async def register(
        self, *, owner_principal_id: str, agent_id: str, role: str,
        team_id: str | None = None, parent_agent_id: str | None = None,
    ) -> dict[str, object]:
        records = await self.register_many(
            owner_principal_id=owner_principal_id,
            agents=[{"agent_id": agent_id, "role": role,
                     "team_id": team_id, "parent_agent_id": parent_agent_id}],
        )
        return records[0]

    async def register_many(
        self, *, owner_principal_id: str, agents: list[dict[str, str | None]],
    ) -> list[dict[str, object]]:
        owner = owner_principal_id.strip()
        if not owner or not agents:
            raise ValueError("owner and at least one agent are required")
        prepared: list[tuple[str, str, str | None, str | None]] = []
        seen: set[str] = set()
        for agent in agents:
            identity = str(agent.get("agent_id") or "").strip()
            role = str(agent.get("role") or "").strip()
            team_id = agent.get("team_id")
            parent_id = agent.get("parent_agent_id")
            if not identity or not role:
                raise ValueError("agent_id and role are required")
            if len(identity) > 256 or len(role) > 128:
                raise ValueError("agent_id or role exceeds its length limit")
            if identity in seen:
                raise ValueError("agent IDs must be unique within a registration batch")
            if parent_id is not None and (not isinstance(parent_id, str) or not parent_id.strip()):
                raise ValueError("parent_agent_id must be a non-empty string")
            if team_id is not None and (not isinstance(team_id, str) or not team_id.strip()):
                raise ValueError("team_id must be a non-empty string")
            seen.add(identity)
            prepared.append((identity, role, team_id, parent_id))
        if any(parent is not None and parent not in seen for _, _, _, parent in prepared):
            raise ValueError("parent_agent_id must reference an agent in the same registration batch")
        now = time.time()

        def write() -> list[dict[str, object]]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.executemany(
                    """INSERT INTO sofia_agents
                       (owner_principal_id,agent_id,role,status,team_id,parent_agent_id,created_at,updated_at)
                       VALUES(?,?,?,'active',?,?,?,?)""",
                    [(owner, identity, role, team, parent, now, now)
                     for identity, role, team, parent in prepared],
                )
                rows = db.execute(
                    """SELECT agent_id,role,status,team_id,parent_agent_id,created_at,updated_at,last_heartbeat_at
                       FROM sofia_agents WHERE owner_principal_id=? AND agent_id IN (%s)"""
                    % ",".join("?" for _ in prepared),
                    (owner, *(item[0] for item in prepared)),
                ).fetchall()
                db.commit()
            by_id = {row["agent_id"]: dict(row) for row in rows}
            return [by_id[identity] for identity, _, _, _ in prepared]
        return await asyncio.to_thread(write)

    async def set_status(
        self, *, owner_principal_id: str, agent_id: str, status: AgentStatus,
    ) -> bool:
        if status not in ("active", "paused", "revoked"):
            raise ValueError("invalid agent status")
        if not owner_principal_id.strip() or not agent_id.strip():
            raise ValueError("owner and agent_id are required")
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT status FROM sofia_agents WHERE owner_principal_id=? AND agent_id=?",
                    (owner_principal_id.strip(), agent_id.strip()),
                ).fetchone()
                if row is None or (row["status"] == "revoked" and status != "revoked"):
                    db.rollback()
                    return False
                if status in ("paused", "revoked") and row["status"] != "revoked":
                    db.execute(
                        """WITH RECURSIVE descendants(agent_id) AS (
                               SELECT ?
                               UNION
                               SELECT child.agent_id FROM sofia_agents AS child
                               JOIN descendants AS parent ON child.parent_agent_id=parent.agent_id
                               WHERE child.owner_principal_id=?
                                 AND child.team_id=(SELECT team_id FROM sofia_agents
                                                    WHERE owner_principal_id=? AND agent_id=?)
                           )
                           UPDATE sofia_agents SET status=?,updated_at=?
                           WHERE owner_principal_id=?
                             AND agent_id IN (SELECT agent_id FROM descendants)
                             AND (?='revoked' OR status!='revoked')""",
                        (agent_id.strip(), owner_principal_id.strip(),
                         owner_principal_id.strip(), agent_id.strip(), status, now,
                         owner_principal_id.strip(), status),
                    )
                else:
                    db.execute(
                        """UPDATE sofia_agents SET status=?,updated_at=?
                           WHERE owner_principal_id=? AND agent_id=?""",
                        (status, now, owner_principal_id.strip(), agent_id.strip()),
                    )
                db.commit()
                return True
        return await asyncio.to_thread(write)

    async def get(self, *, owner_principal_id: str, agent_id: str) -> dict[str, object] | None:
        def read() -> dict[str, object] | None:
            with self._connect() as db:
                row = db.execute(
                    """SELECT agent_id,role,status,team_id,parent_agent_id,created_at,updated_at,last_heartbeat_at
                       FROM sofia_agents WHERE owner_principal_id=? AND agent_id=?""",
                    (owner_principal_id.strip(), agent_id.strip()),
                ).fetchone()
            return dict(row) if row else None
        return await asyncio.to_thread(read)

    async def list(self, *, owner_principal_id: str, limit: int = 100) -> list[dict[str, object]]:
        bounded = max(1, min(limit, 500))

        def read() -> list[dict[str, object]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT agent_id,role,status,team_id,parent_agent_id,created_at,updated_at,last_heartbeat_at
                       FROM sofia_agents WHERE owner_principal_id=? ORDER BY created_at DESC LIMIT ?""",
                    (owner_principal_id.strip(), bounded),
                ).fetchall()
            return [dict(row) for row in rows]
        return await asyncio.to_thread(read)

    async def list_team(self, *, owner_principal_id: str, team_id: str) -> list[dict[str, object]]:
        def read() -> list[dict[str, object]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT agent_id,role,status,team_id,parent_agent_id,created_at,updated_at,last_heartbeat_at
                       FROM sofia_agents WHERE owner_principal_id=? AND team_id=?
                       ORDER BY created_at,agent_id""",
                    (owner_principal_id.strip(), team_id),
                ).fetchall()
            return [dict(row) for row in rows]
        return await asyncio.to_thread(read)

    async def delete_team(self, *, owner_principal_id: str, team_id: str) -> int:
        """Remove a just-created team during failed orchestration compensation.

        Team IDs are generated by AgentArmy and are not exposed until enqueueing
        succeeds. Restrict deletion to the authenticated owner and exact team ID.
        """
        owner, team = owner_principal_id.strip(), team_id.strip()
        if not owner or not team:
            raise ValueError("owner_principal_id and team_id are required")

        def write() -> int:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                cursor = db.execute(
                    "DELETE FROM sofia_agents WHERE owner_principal_id=? AND team_id=?",
                    (owner, team),
                )
                db.commit()
                return cursor.rowcount
        return await asyncio.to_thread(write)

    async def heartbeat(self, *, owner_principal_id: str, agent_id: str) -> bool:
        """Record liveness only for an active, owner-scoped agent identity."""
        owner, identity = owner_principal_id.strip(), agent_id.strip()
        if not owner or not identity:
            return False
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                cursor = db.execute(
                    """UPDATE sofia_agents SET last_heartbeat_at=?,updated_at=?
                       WHERE owner_principal_id=? AND agent_id=? AND status='active'""",
                    (now, now, owner, identity),
                )
                return cursor.rowcount == 1
        return await asyncio.to_thread(write)

    async def is_active(self, *, owner_principal_id: str, agent_id: str) -> bool:
        record = await self.get(owner_principal_id=owner_principal_id, agent_id=agent_id)
        return bool(record and record["status"] == "active")
