"""Owner-scoped durable identities and lifecycle state for Sofia agents."""
from __future__ import annotations

import asyncio
import sqlite3
import time
from pathlib import Path
from typing import Literal

AgentStatus = Literal["active", "paused", "revoked"]


class SQLiteAgentDirectory:
    """Persist agent identity separately from untrusted task payloads."""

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
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY(owner_principal_id, agent_id)
                )
            """)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    async def register(
        self, *, owner_principal_id: str, agent_id: str, role: str,
    ) -> dict[str, object]:
        owner, identity, title = owner_principal_id.strip(), agent_id.strip(), role.strip()
        if not owner or not identity or not title:
            raise ValueError("owner, agent_id, and role are required")
        if len(identity) > 256 or len(title) > 128:
            raise ValueError("agent_id or role exceeds its length limit")
        now = time.time()

        def write() -> dict[str, object]:
            with self._connect() as db:
                db.execute(
                    """INSERT INTO sofia_agents
                       (owner_principal_id,agent_id,role,status,created_at,updated_at)
                       VALUES(?,?,?,'active',?,?)""",
                    (owner, identity, title, now, now),
                )
                row = db.execute(
                    """SELECT agent_id,role,status,created_at,updated_at FROM sofia_agents
                       WHERE owner_principal_id=? AND agent_id=?""", (owner, identity),
                ).fetchone()
                return dict(row)
        return await asyncio.to_thread(write)

    async def set_status(
        self, *, owner_principal_id: str, agent_id: str, status: AgentStatus,
    ) -> bool:
        if status not in ("active", "paused", "revoked"):
            raise ValueError("invalid agent status")
        if not owner_principal_id.strip() or not agent_id.strip():
            raise ValueError("owner and agent_id are required")
        if status == "active":
            # Revocation is terminal; a new identity must be registered instead.
            return await self._set_non_revoked_status(owner_principal_id, agent_id, status)
        return await self._set_non_revoked_status(owner_principal_id, agent_id, status)

    async def _set_non_revoked_status(self, owner: str, agent_id: str, status: AgentStatus) -> bool:
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT status FROM sofia_agents WHERE owner_principal_id=? AND agent_id=?",
                    (owner.strip(), agent_id.strip()),
                ).fetchone()
                if row is None or (row["status"] == "revoked" and status != "revoked"):
                    db.rollback()
                    return False
                db.execute(
                    """UPDATE sofia_agents SET status=?,updated_at=?
                       WHERE owner_principal_id=? AND agent_id=?""",
                    (status, now, owner.strip(), agent_id.strip()),
                )
                db.commit()
                return True
        return await asyncio.to_thread(write)

    async def get(self, *, owner_principal_id: str, agent_id: str) -> dict[str, object] | None:
        def read() -> dict[str, object] | None:
            with self._connect() as db:
                row = db.execute(
                    """SELECT agent_id,role,status,created_at,updated_at FROM sofia_agents
                       WHERE owner_principal_id=? AND agent_id=?""",
                    (owner_principal_id.strip(), agent_id.strip()),
                ).fetchone()
            return dict(row) if row else None
        return await asyncio.to_thread(read)

    async def list(self, *, owner_principal_id: str, limit: int = 100) -> list[dict[str, object]]:
        bounded = max(1, min(limit, 500))

        def read() -> list[dict[str, object]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT agent_id,role,status,created_at,updated_at FROM sofia_agents
                       WHERE owner_principal_id=? ORDER BY created_at DESC LIMIT ?""",
                    (owner_principal_id.strip(), bounded),
                ).fetchall()
            return [dict(row) for row in rows]
        return await asyncio.to_thread(read)

    async def is_active(self, *, owner_principal_id: str, agent_id: str) -> bool:
        record = await self.get(owner_principal_id=owner_principal_id, agent_id=agent_id)
        return bool(record and record["status"] == "active")
