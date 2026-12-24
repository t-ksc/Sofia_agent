"""Owner-scoped, one-time SQLite approval requests for tool side effects."""
from __future__ import annotations

import asyncio
import json
import re
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any, Mapping

from .security import ToolEffect


class SQLiteApprovalStore:
    """Single-host approval inbox; approval is bound to principal/tool/exact input hash."""
    def __init__(self, database: str, *, ttl_seconds: float = 120,
                 poll_interval: float = 0.25) -> None:
        if ttl_seconds <= 0 or poll_interval <= 0:
            raise ValueError("Approval TTL and poll interval must be positive")
        self.database, self.ttl_seconds, self.poll_interval = database, ttl_seconds, poll_interval
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_tool_approvals (
                    id TEXT PRIMARY KEY,
                    principal_id TEXT NOT NULL,
                    tool TEXT NOT NULL,
                    input_hash TEXT NOT NULL,
                    effects_json TEXT NOT NULL,
                    input_json TEXT NOT NULL DEFAULT '{}',
                    status TEXT NOT NULL CHECK(status IN
                      ('pending','approved','denied','consumed','expired')),
                    created_at REAL NOT NULL,
                    expires_at REAL NOT NULL,
                    decided_at REAL
                )
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(sofia_tool_approvals)")}
            if "input_json" not in columns:
                db.execute("ALTER TABLE sofia_tool_approvals ADD COLUMN input_json TEXT NOT NULL DEFAULT '{}' ")
            db.execute("CREATE INDEX IF NOT EXISTS sofia_approvals_owner_status "
                       "ON sofia_tool_approvals(principal_id,status,created_at)")

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    async def request(self, *, principal_id: str | None, tool: str, input_hash: str,
                      input_preview: Mapping[str, Any],
                      effects: tuple[ToolEffect, ...]) -> bool:
        if not principal_id:
            return False
        if not isinstance(input_hash, str) or re.fullmatch(r"[a-fA-F0-9]{64}", input_hash) is None:
            raise ValueError("Approval action hash must be a 64-character SHA-256 hex digest")
        request_id = str(uuid.uuid4())
        now = time.time()

        def redact(value: Any, key: str = "") -> Any:
            if any(word in key.lower() for word in ("secret", "password", "token", "api_key", "authorization")):
                return "[REDACTED]"
            if isinstance(value, dict):
                return {str(k): redact(v, str(k)) for k, v in value.items()}
            if isinstance(value, list):
                return [redact(item) for item in value]
            return value

        preview_json = json.dumps(redact(dict(input_preview)), ensure_ascii=False, sort_keys=True)

        def create() -> None:
            with self._connect() as db:
                db.execute(
                    """INSERT INTO sofia_tool_approvals
                       (id,principal_id,tool,input_hash,effects_json,input_json,status,created_at,expires_at)
                       VALUES(?,?,?,?,?,?,'pending',?,?)""",
                    (request_id, principal_id, tool, input_hash,
                     json.dumps([effect.value for effect in effects]), preview_json,
                     now, now + self.ttl_seconds),
                )

        await asyncio.to_thread(create)
        while True:
            def poll() -> str:
                now_inner = time.time()
                with self._connect() as db:
                    db.execute("BEGIN IMMEDIATE")
                    db.execute(
                        "UPDATE sofia_tool_approvals SET status='expired' "
                        "WHERE id=? AND status IN ('pending','approved') AND expires_at<=?",
                        (request_id, now_inner),
                    )
                    row = db.execute(
                        "SELECT status FROM sofia_tool_approvals WHERE id=? AND principal_id=?",
                        (request_id, principal_id),
                    ).fetchone()
                    if row is None:
                        db.rollback()
                        return "expired"
                    status = str(row["status"])
                    if status == "approved":
                        db.execute(
                            "UPDATE sofia_tool_approvals SET status='consumed',decided_at=? "
                            "WHERE id=? AND status='approved'",
                            (now_inner, request_id),
                        )
                        db.commit()
                        return "consumed"
                    db.commit()
                    return status

            status = await asyncio.to_thread(poll)
            if status == "consumed":
                return True
            if status in {"denied", "expired"}:
                return False
            await asyncio.sleep(self.poll_interval)

    async def list_pending(self, principal_id: str, *, limit: int = 50) -> list[dict]:
        now = time.time()

        def read() -> list[dict]:
            with self._connect() as db:
                db.execute(
                    "UPDATE sofia_tool_approvals SET status='expired' "
                    "WHERE status IN ('pending','approved') AND expires_at<=?", (now,),
                )
                rows = db.execute(
                    """SELECT id,tool,input_hash,effects_json,input_json,created_at,expires_at
                       FROM sofia_tool_approvals WHERE principal_id=? AND status='pending'
                       ORDER BY created_at LIMIT ?""",
                    (principal_id, max(1, min(limit, 100))),
                ).fetchall()
            return [{
                "id": row["id"], "tool": row["tool"], "input_hash": row["input_hash"],
                "effects": json.loads(row["effects_json"]),
                "input": json.loads(row["input_json"]),
                "created_at": row["created_at"], "expires_at": row["expires_at"],
            } for row in rows]

        return await asyncio.to_thread(read)

    async def decide(self, request_id: str, principal_id: str, *, input_hash: str, approve: bool) -> bool:
        if not isinstance(input_hash, str) or re.fullmatch(r"[a-fA-F0-9]{64}", input_hash) is None:
            return False
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                cursor = db.execute(
                    """UPDATE sofia_tool_approvals SET status=?,decided_at=?
                       WHERE id=? AND principal_id=? AND input_hash=? AND status='pending' AND expires_at>?""",
                    ("approved" if approve else "denied", now, request_id, principal_id, input_hash, now),
                )
                db.commit()
                return cursor.rowcount == 1

        return await asyncio.to_thread(write)
