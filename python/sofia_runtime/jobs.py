"""Transactional SQLite persistence for durable Sofia jobs."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
import uuid
from typing import Any

from .crypto import KeyRing
from .encrypted_sqlite import decode_json, encode_json, secure_sqlite_path


class SQLiteJobStore:
    """Single-host durable job store using SQLite transactions and worker leases.

    Place the database on a persistent Railway volume. For multi-host workers use
    a shared transactional database service rather than a local SQLite file.
    """
    def __init__(self, database: str, *, keyring: KeyRing | None = None) -> None:
        self.database = database
        self.keyring = keyring
        secure_sqlite_path(database)
        self._initialize()

    def _purpose(self, job_id: str, principal_id: str | None, field: str) -> str:
        return "sqlite:jobs:v1:" + job_id + ":" + (principal_id or "") + ":" + field

    def _encode(self, value: Any, job_id: str, principal_id: str | None, field: str) -> str:
        if self.keyring is None:
            return value if field == "task" else json.dumps(value, default=str)
        return encode_json(value, keyring=self.keyring, purpose=self._purpose(job_id, principal_id, field))

    def _decode(self, raw: str, job_id: str, principal_id: str | None, field: str) -> Any:
        if self.keyring is None:
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                if field == "task":
                    return raw
                raise
            if isinstance(parsed, dict) and parsed.get("algorithm") == "CHACHA20-POLY1305":
                raise ValueError("Encrypted SQLite record requires its configured keyring")
            return raw if field == "task" else parsed
        if field == "task":
            try:
                envelope = json.loads(raw)
            except json.JSONDecodeError as exc:
                raise ValueError("Legacy plaintext SQLite job task detected; explicit migration is required") from exc
            if not isinstance(envelope, dict) or envelope.get("algorithm") != "CHACHA20-POLY1305":
                raise ValueError("Legacy plaintext SQLite job task detected; explicit migration is required")
        return decode_json(raw, keyring=self.keyring, purpose=self._purpose(job_id, principal_id, field))

    def _connect(self) -> sqlite3.Connection:
        secure_sqlite_path(self.database)
        connection = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("PRAGMA busy_timeout=15000")
        secure_sqlite_path(self.database)
        return connection

    def _initialize(self) -> None:
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_jobs (
                    id TEXT PRIMARY KEY,
                    status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled')),
                    task TEXT NOT NULL,
                    principal_id TEXT,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    lease_owner TEXT,
                    lease_expires_at REAL,
                    payload_json TEXT NOT NULL DEFAULT '{}',
                    result_json TEXT,
                    error TEXT
                )
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(sofia_jobs)")}
            if "cancel_requested_at" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN cancel_requested_at REAL")
            if "reconciled_at" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciled_at REAL")
            if "reconciled_by" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciled_by TEXT")
            if "reconciliation_note" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciliation_note TEXT")
            if "error_json" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN error_json TEXT")
            db.execute("CREATE INDEX IF NOT EXISTS sofia_jobs_status_created ON sofia_jobs(status, created_at)")

    async def submit(self, task: str, *, principal_id: str | None = None,
                     payload: dict[str, Any] | None = None) -> dict[str, Any]:
        if not task.strip():
            raise ValueError("Task must not be empty")
        now, job_id = time.time(), str(uuid.uuid4())
        stored_task = self._encode(task, job_id, principal_id, "task")
        stored_payload = self._encode(payload or {}, job_id, principal_id, "payload")
        def write() -> dict[str, Any]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute(
                    "INSERT INTO sofia_jobs(id,status,task,principal_id,created_at,updated_at,payload_json) VALUES(?,?,?,?,?,?,?)",
                    (job_id, "queued", stored_task, principal_id, now, now, stored_payload),
                )
                db.commit()
            return self.get_sync(job_id)
        return await asyncio.to_thread(write)

    def get_sync(self, job_id: str) -> dict[str, Any]:
        with self._connect() as db:
            row = db.execute("SELECT * FROM sofia_jobs WHERE id=?", (job_id,)).fetchone()
        if row is None:
            raise KeyError(job_id)
        value = dict(row)
        principal_id = value.get("principal_id")
        value["task"] = self._decode(value["task"], job_id, principal_id, "task")
        value["payload"] = self._decode(value.pop("payload_json"), job_id, principal_id, "payload")
        result_raw = value.pop("result_json")
        value["result"] = self._decode(result_raw, job_id, principal_id, "result") if result_raw else None
        error_raw = value.pop("error_json", None)
        if error_raw:
            value["error"] = self._decode(error_raw, job_id, principal_id, "error")
        elif self.keyring is not None and value.get("error") not in {
            None,
            "Worker lease expired; execution outcome is uncertain. Manual reconciliation required; automatic replay blocked.",
            "Cancellation requested; worker stopped",
            "Cancelled by owner",
            "Cancellation requested by owner",
        }:
            raise ValueError("Legacy plaintext SQLite job error detected; explicit migration is required")
        return value

    def get_owned_sync(self, job_id: str, *, principal_id: str) -> dict[str, Any]:
        """Fetch a job only when its authenticated owner matches the query."""
        with self._connect() as db:
            row = db.execute(
                "SELECT * FROM sofia_jobs WHERE id=? AND principal_id=?",
                (job_id, principal_id),
            ).fetchone()
        if row is None:
            raise KeyError(job_id)
        value = dict(row)
        value["payload"] = json.loads(value.pop("payload_json"))
        value["result"] = json.loads(value.pop("result_json")) if value["result_json"] else None
        value.pop("result_json")
        return value

    async def get_owned(self, job_id: str, *, principal_id: str) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.get_owned_sync, job_id, principal_id=principal_id,
        )

    async def get(self, job_id: str) -> dict[str, Any]:
        return await asyncio.to_thread(self.get_sync, job_id)

    async def claim_next(self, *, worker_id: str, lease_seconds: float = 30) -> dict[str, Any] | None:
        """Atomically claim the oldest queued job; expired running jobs are never replayed."""
        if not worker_id.strip():
            raise ValueError("worker_id must not be empty")
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        now = time.time()
        def write() -> dict[str, Any] | None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                # A crashed worker may leave a running row forever. Mark expired leases
                # as uncertain before polling, but never replay those jobs automatically.
                db.execute(
                    """UPDATE sofia_jobs SET status='failed',updated_at=?,lease_owner=NULL,
                       lease_expires_at=NULL,
                       error='Worker lease expired; execution outcome is uncertain. Manual reconciliation required; automatic replay blocked.'
                       WHERE status='running' AND (lease_expires_at IS NULL OR lease_expires_at<=?)""",
                    (now, now),
                )
                row = db.execute(
                    "SELECT id FROM sofia_jobs WHERE status='queued' ORDER BY created_at,id LIMIT 1"
                ).fetchone()
                if row is None:
                    db.rollback()
                    return None
                cursor = db.execute(
                    """UPDATE sofia_jobs SET status='running',lease_owner=?,lease_expires_at=?,
                       updated_at=?,error=NULL WHERE id=? AND status='queued'""",
                    (worker_id, now + lease_seconds, now, row["id"]),
                )
                if cursor.rowcount != 1:
                    db.rollback()
                    return None
                db.commit()
            return self.get_sync(row["id"])
        return await asyncio.to_thread(write)

    async def claim(self, job_id: str, *, worker_id: str, lease_seconds: float = 30) -> dict[str, Any] | None:
        if not worker_id.strip():
            raise ValueError("worker_id must not be empty")
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        now = time.time()
        def write() -> dict[str, Any] | None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT status,lease_expires_at FROM sofia_jobs WHERE id=?", (job_id,)).fetchone()
                if row is None or row["status"] != "queued":
                    if row is not None and row["status"] == "running":
                        expiry = row["lease_expires_at"]
                        if expiry is None or expiry <= now:
                            db.execute(
                                """UPDATE sofia_jobs SET status='failed',updated_at=?,lease_owner=NULL,
                                   lease_expires_at=NULL,
                                   error='Worker lease expired; execution outcome is uncertain. Manual reconciliation required; automatic replay blocked.'
                                   WHERE id=? AND status='running' AND lease_expires_at IS ?""",
                                (now, job_id, expiry),
                            )
                            db.commit()
                        else:
                            db.rollback()
                    else:
                        db.rollback()
                    return None
                db.execute(
                    """UPDATE sofia_jobs SET status='running',lease_owner=?,lease_expires_at=?,
                       updated_at=?,error=NULL WHERE id=? AND status='queued'""",
                    (worker_id, now + lease_seconds, now, job_id),
                )
                db.commit()
            return self.get_sync(job_id)
        return await asyncio.to_thread(write)

    async def heartbeat(self, job_id: str, *, worker_id: str, lease_seconds: float = 30) -> bool:
        now = time.time()
        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                cursor = db.execute(
                    "UPDATE sofia_jobs SET lease_expires_at=?,updated_at=? WHERE id=? AND status='running' AND lease_owner=? AND lease_expires_at>? AND cancel_requested_at IS NULL",
                    (now + lease_seconds, now, job_id, worker_id, now),
                )
                db.commit()
                return cursor.rowcount == 1
        return await asyncio.to_thread(write)

    async def finish(self, job_id: str, *, worker_id: str, result: Any = None,
                     error: str | None = None) -> bool:
        now = time.time()
        status = "failed" if error else "completed"
        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                owner = db.execute("SELECT principal_id FROM sofia_jobs WHERE id=?", (job_id,)).fetchone()
                principal_id = owner["principal_id"] if owner else None
                stored_result = self._encode(result, job_id, principal_id, "result") if result is not None else None
                stored_error = self._encode(error, job_id, principal_id, "error") if error else None
                cursor = db.execute(
                    """UPDATE sofia_jobs SET
                       status=CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE ? END,
                       result_json=?,error_json=?,
                       error=CASE WHEN cancel_requested_at IS NOT NULL
                         THEN 'Cancellation requested; worker stopped'
                         WHEN ? IS NOT NULL THEN 'Job failed' ELSE NULL END,updated_at=?,
                       lease_owner=NULL,lease_expires_at=NULL
                       WHERE id=? AND status='running' AND lease_owner=? AND lease_expires_at>?""",
                    (status, stored_result, stored_error, error, now, job_id, worker_id, now),
                )
                db.commit()
                return cursor.rowcount == 1
        return await asyncio.to_thread(write)

    async def cancel(self, job_id: str, *, principal_id: str) -> bool:
        now = time.time()
        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                queued = db.execute(
                    """UPDATE sofia_jobs SET status='cancelled',updated_at=?,error='Cancelled by owner'
                       WHERE id=? AND principal_id=? AND status='queued'""",
                    (now, job_id, principal_id),
                )
                running = db.execute(
                    """UPDATE sofia_jobs SET cancel_requested_at=?,updated_at=?,
                       error='Cancellation requested by owner'
                       WHERE id=? AND principal_id=? AND status='running' AND cancel_requested_at IS NULL""",
                    (now, now, job_id, principal_id),
                )
                db.commit()
                return queued.rowcount == 1 or running.rowcount == 1
        return await asyncio.to_thread(write)

    async def is_cancel_requested(self, job_id: str, *, worker_id: str) -> bool:
        def read() -> bool:
            with self._connect() as db:
                row = db.execute(
                    "SELECT cancel_requested_at FROM sofia_jobs WHERE id=? AND status='running' AND lease_owner=?",
                    (job_id, worker_id),
                ).fetchone()
            return row is not None and row["cancel_requested_at"] is not None
        return await asyncio.to_thread(read)

    async def requeue_after_reconciliation(
        self, job_id: str, *, principal_id: str, confirmed_no_side_effect: bool,
        reconciliation_note: str,
    ) -> bool:
        """Explicitly requeue an interrupted job only after owner reconciliation."""
        note = reconciliation_note.strip()
        if not confirmed_no_side_effect:
            raise ValueError("Explicit no-side-effect confirmation is required")
        if len(note) < 12:
            raise ValueError("A reconciliation note of at least 12 characters is required")
        now = time.time()
        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                cursor = db.execute(
                    """UPDATE sofia_jobs SET status='queued',updated_at=?,error=NULL,
                       lease_owner=NULL,lease_expires_at=NULL,cancel_requested_at=NULL,
                       reconciled_at=?,reconciled_by=?,reconciliation_note=?
                       WHERE id=? AND principal_id=? AND status='failed'
                         AND error LIKE 'Worker lease expired; execution outcome is uncertain.%'""",
                    (now, now, principal_id, note, job_id, principal_id),
                )
                db.commit()
                return cursor.rowcount == 1
        return await asyncio.to_thread(write)

    async def list(self, *, principal_id: str, limit: int = 100) -> list[dict[str, Any]]:
        bounded = max(1, min(limit, 500))
        def read() -> list[dict[str, Any]]:
            with self._connect() as db:
                ids = db.execute(
                    "SELECT id FROM sofia_jobs WHERE principal_id=? ORDER BY created_at DESC LIMIT ?",
                    (principal_id, bounded),
                ).fetchall()
            return [self.get_sync(row["id"]) for row in ids]
        return await asyncio.to_thread(read)
