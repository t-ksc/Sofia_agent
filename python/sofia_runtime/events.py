"""Owner-scoped, bounded SQLite event history for Python Brain runs."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from pathlib import Path
from typing import Any, Mapping

from .crypto import KeyRing
from .encrypted_sqlite import decode_json, encode_json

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

    def __init__(self, database: str, *, max_events_per_run: int = 500, keyring: KeyRing | None = None) -> None:
        if max_events_per_run < 1:
            raise ValueError("max_events_per_run must be positive")
        self.database = database
        self.max_events_per_run = max_events_per_run
        self.keyring = keyring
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

    def _purpose(self, run_id: str, principal_id: str, sequence: int) -> str:
        return "sqlite:events:v1:" + run_id + ":" + principal_id + ":" + str(sequence)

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
                    (run_id, principal_id, now, "{}"),
                )
                sequence = int(cursor.lastrowid)
                stored_payload = encode_json(
                    safe_event, keyring=self.keyring,
                    purpose=self._purpose(run_id, principal_id, sequence),
                )
                db.execute(
                    "UPDATE sofia_run_events SET event_json=? WHERE sequence=?",
                    (stored_payload, sequence),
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
                    "event": decode_json(
                        row["event_json"], keyring=self.keyring,
                        purpose=self._purpose(run_id, principal_id, row["sequence"]),
                    ),
                }
                for row in rows
            ]

        return await asyncio.to_thread(read)
