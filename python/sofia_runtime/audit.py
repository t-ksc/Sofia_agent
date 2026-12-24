"""SQLite-backed, tamper-evident audit records for a single Sofia host.

This provides integrity/authenticity via an HMAC chain; it does NOT encrypt records.
Keep event payloads redacted and protect the database and key as separate secrets.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import sqlite3
import time
from pathlib import Path
from typing import Any, Mapping


class SQLiteHMACAuditSink:
    def __init__(self, database: str, secret: str) -> None:
        if len(secret.encode("utf-8")) < 32:
            raise ValueError("SOFIA_AUDIT_SECRET must contain at least 32 bytes")
        self.database = database
        self._key = secret.encode("utf-8")
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_security_audit (
                    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                    created_at REAL NOT NULL,
                    event_json TEXT NOT NULL,
                    previous_mac TEXT NOT NULL,
                    record_mac TEXT NOT NULL
                )
            """)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    def _mac(self, sequence: int, created_at: float, event_json: str,
             previous_mac: str) -> str:
        message = json.dumps(
            [sequence, created_at, event_json, previous_mac],
            ensure_ascii=False, separators=(",", ":"),
        ).encode("utf-8")
        return hmac.new(self._key, message, hashlib.sha256).hexdigest()

    async def record(self, event: Mapping[str, Any]) -> None:
        import asyncio
        safe_event = json.loads(json.dumps(dict(event), ensure_ascii=False, default=str))
        event_json = json.dumps(
            safe_event, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
        )
        await asyncio.to_thread(self._record_sync, event_json)

    def _record_sync(self, event_json: str) -> None:
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            previous = db.execute(
                "SELECT sequence, record_mac FROM sofia_security_audit ORDER BY sequence DESC LIMIT 1"
            ).fetchone()
            sequence = (int(previous["sequence"]) + 1) if previous else 1
            previous_mac = str(previous["record_mac"]) if previous else "0" * 64
            created_at = time.time()
            record_mac = self._mac(sequence, created_at, event_json, previous_mac)
            db.execute(
                """INSERT INTO sofia_security_audit
                   (sequence,created_at,event_json,previous_mac,record_mac)
                   VALUES(?,?,?,?,?)""",
                (sequence, created_at, event_json, previous_mac, record_mac),
            )
            db.commit()

    def verify(self) -> bool:
        expected_previous = "0" * 64
        expected_sequence = 1
        with self._connect() as db:
            rows = db.execute(
                "SELECT sequence,created_at,event_json,previous_mac,record_mac "
                "FROM sofia_security_audit ORDER BY sequence"
            ).fetchall()
        for row in rows:
            if int(row["sequence"]) != expected_sequence:
                return False
            if not hmac.compare_digest(str(row["previous_mac"]), expected_previous):
                return False
            expected_mac = self._mac(
                expected_sequence, float(row["created_at"]),
                str(row["event_json"]), expected_previous,
            )
            if not hmac.compare_digest(str(row["record_mac"]), expected_mac):
                return False
            expected_previous = expected_mac
            expected_sequence += 1
        return True
