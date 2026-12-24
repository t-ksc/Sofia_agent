"""Owner-scoped, bounded SQLite event history for Python Brain runs."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any, Mapping

_REDACTED = "[REDACTED]"
_SENSITIVE_KEYS = {
    "authorization", "api_key", "apikey", "x_api_key", "access_token",
    "refresh_token", "client_secret", "password", "secret", "private_key",
    "cookie", "set_cookie",
}


def _safe_value(value: Any, *, depth: int = 0) -> Any:
    """Bound event payloads and redact common credential-bearing fields."""
    if depth > 8:
        return "[TRUNCATED]"
    if isinstance(value, Mapping):
        safe: dict[str, Any] = {}
        for key, item in list(value.items())[:100]:
            name = str(key)
            normalized = name.lower().replace("-", "_")
            safe[name] = (
                _REDACTED
                if normalized in _SENSITIVE_KEYS
                else _safe_value(item, depth=depth + 1)
            )
        return safe
    if isinstance(value, (list, tuple)):
        return [_safe_value(item, depth=depth + 1) for item in value[:100]]
    if isinstance(value, str):
        return value[:4000]
    if value is None or isinstance(value, (bool, int, float)):
        return value
    return str(value)[:1000]


class SQLiteRunEventStore:
    """Persistent event history scoped to the authenticated job owner.

    This store does not create or authorize runs. Callers must supply the
    principal from authenticated server context, never from event payloads.
    """

    def __init__(self, database: str, *, max_events_per_run: int = 500) -> None:
        if max_events_per_run < 1:
            raise ValueError("max_events_per_run must be positive")
        self.database = database
        self.max_events_per_run = max_events_per_run
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_run_events (
                    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                    run_id TEXT NOT NULL,
                    principal_id TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    event_json TEXT NOT NULL
                )
            """)
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_run_events_owner_cursor "
                "ON sofia_run_events(principal_id, run_id, sequence)"
            )
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_run_checkpoints (
                    run_id TEXT NOT NULL,
                    principal_id TEXT NOT NULL,
                    state TEXT NOT NULL,
                    status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled','interrupted')),
                    sequence INTEGER NOT NULL,
                    updated_at REAL NOT NULL,
                    event_json TEXT NOT NULL,
                    PRIMARY KEY(run_id, principal_id)
                )
            """)
            # A process restart invalidates in-memory execution state. Preserve the
            # last durable checkpoint as interrupted; never imply resumability.
            db.execute(
                "UPDATE sofia_run_checkpoints SET status='interrupted' WHERE status='running'"
            )

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    async def append(
        self, run_id: str, *, principal_id: str, event: Mapping[str, Any]
    ) -> int:
        if not run_id.strip() or not principal_id.strip():
            raise ValueError("run_id and principal_id are required")
        safe_event = _safe_value(dict(event))
        payload = json.dumps(safe_event, ensure_ascii=False, separators=(",", ":"))
        now = time.time()

        def write() -> int:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                cursor = db.execute(
                    "INSERT INTO sofia_run_events"
                    "(run_id,principal_id,created_at,event_json) VALUES(?,?,?,?)",
                    (run_id, principal_id, now, payload),
                )
                sequence = int(cursor.lastrowid)
                if safe_event.get("type") == "brain.state":
                    state = str(safe_event.get("state", "unknown"))
                    status = state if state in {"completed", "failed", "cancelled"} else "running"
                    db.execute(
                        """INSERT INTO sofia_run_checkpoints
                           (run_id,principal_id,state,status,sequence,updated_at,event_json)
                           VALUES(?,?,?,?,?,?,?)
                           ON CONFLICT(run_id,principal_id) DO UPDATE SET
                             state=excluded.state,status=excluded.status,
                             sequence=excluded.sequence,updated_at=excluded.updated_at,
                             event_json=excluded.event_json""",
                        (run_id, principal_id, state, status, sequence, now, payload),
                    )
                db.execute(
                    """DELETE FROM sofia_run_events WHERE run_id=? AND principal_id=?
                       AND sequence NOT IN (
                         SELECT sequence FROM sofia_run_events
                         WHERE run_id=? AND principal_id=?
                         ORDER BY sequence DESC LIMIT ?
                       )""",
                    (
                        run_id,
                        principal_id,
                        run_id,
                        principal_id,
                        self.max_events_per_run,
                    ),
                )
                db.commit()
                return sequence

        return await asyncio.to_thread(write)

    async def list(
        self,
        run_id: str,
        *,
        principal_id: str,
        after: int = 0,
        limit: int = 100,
    ) -> list[dict[str, Any]]:
        if not run_id.strip() or not principal_id.strip():
            raise ValueError("run_id and principal_id are required")
        if after < 0:
            raise ValueError("after cursor must not be negative")
        if limit < 1:
            raise ValueError("limit must be positive")
        bounded = min(limit, 200)

        def read() -> list[dict[str, Any]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT sequence,created_at,event_json FROM sofia_run_events
                       WHERE run_id=? AND principal_id=? AND sequence>?
                       ORDER BY sequence ASC LIMIT ?""",
                    (run_id, principal_id, after, bounded),
                ).fetchall()
            return [
                {
                    "sequence": row["sequence"],
                    "created_at": row["created_at"],
                    "event": json.loads(row["event_json"]),
                }
                for row in rows
            ]

        return await asyncio.to_thread(read)

    async def get_checkpoint(
        self, run_id: str, *, principal_id: str,
    ) -> dict[str, Any] | None:
        """Return the latest owner-scoped checkpoint; this is diagnostic, not resumable state."""
        if not run_id.strip() or not principal_id.strip():
            raise ValueError("run_id and principal_id are required")

        def read() -> dict[str, Any] | None:
            with self._connect() as db:
                row = db.execute(
                    """SELECT state,status,sequence,updated_at,event_json
                       FROM sofia_run_checkpoints WHERE run_id=? AND principal_id=?""",
                    (run_id, principal_id),
                ).fetchone()
            if row is None:
                return None
            return {
                "run_id": run_id,
                "state": row["state"],
                "status": row["status"],
                "sequence": row["sequence"],
                "updated_at": row["updated_at"],
                "event": json.loads(row["event_json"]),
                "resumable": False,
            }

        return await asyncio.to_thread(read)
