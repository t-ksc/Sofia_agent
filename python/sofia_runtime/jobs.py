"""Transactional SQLite persistence for durable Sofia jobs."""
from __future__ import annotations

import asyncio
import json
import math
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any


class SafeRetryableJobError(Exception):
    """Raised only when the caller knows no external side effect was committed."""


MAX_AUTOMATIC_ATTEMPTS = 3
RETRY_DELAYS_SECONDS = (2, 10)


def classify_job_failure(error: BaseException) -> str:
    if isinstance(error, SafeRetryableJobError):
        return "retryable"
    if isinstance(error, (TimeoutError, asyncio.TimeoutError)):
        return "timeout"
    if isinstance(error, (ValueError, TypeError, PermissionError)):
        return "permanent_failure"
    return "uncertain_side_effect"


class SQLiteJobStore:
    """Single-host durable job store using SQLite transactions and worker leases.

    Place the database on a persistent Railway volume. For multi-host workers use
    a shared transactional database service rather than a local SQLite file.
    """
    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("PRAGMA busy_timeout=15000")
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
            if "attempt_count" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0")
            if "next_attempt_at" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN next_attempt_at REAL")
            if "failure_class" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN failure_class TEXT")
            db.execute("CREATE INDEX IF NOT EXISTS sofia_jobs_status_created ON sofia_jobs(status, created_at)")
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_job_attempts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    job_id TEXT NOT NULL,
                    principal_id TEXT NOT NULL,
                    attempt_number INTEGER NOT NULL,
                    event TEXT NOT NULL,
                    failure_class TEXT,
                    detail TEXT,
                    created_at REAL NOT NULL,
                    FOREIGN KEY(job_id) REFERENCES sofia_jobs(id) ON DELETE CASCADE
                )
            """)
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_job_attempts_owner "
                "ON sofia_job_attempts(job_id,principal_id,created_at)"
            )
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_job_checkpoints (
                    job_id TEXT PRIMARY KEY,
                    principal_id TEXT NOT NULL,
                    checkpoint_json TEXT NOT NULL,
                    updated_at REAL NOT NULL,
                    FOREIGN KEY(job_id) REFERENCES sofia_jobs(id) ON DELETE CASCADE
                )
            """)

    async def save_checkpoint(
        self, job_id: str, *, worker_id: str, checkpoint: dict[str, Any],
    ) -> bool:
        """Persist bounded progress only while this worker owns a live job lease."""
        encoded = json.dumps(checkpoint, ensure_ascii=False, default=str)
        if len(encoded.encode("utf-8")) > 256_000:
            raise ValueError("Job checkpoint exceeds 256 KB")
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    """SELECT principal_id FROM sofia_jobs
                       WHERE id=? AND status='running' AND lease_owner=? AND lease_expires_at>?""",
                    (job_id, worker_id, now),
                ).fetchone()
                if row is None or not row["principal_id"]:
                    db.rollback()
                    return False
                db.execute(
                    """INSERT INTO sofia_job_checkpoints(job_id,principal_id,checkpoint_json,updated_at)
                       VALUES(?,?,?,?)
                       ON CONFLICT(job_id) DO UPDATE SET
                         principal_id=excluded.principal_id,
                         checkpoint_json=excluded.checkpoint_json,
                         updated_at=excluded.updated_at""",
                    (job_id, row["principal_id"], encoded, now),
                )
                db.commit()
                return True

        return await asyncio.to_thread(write)

    async def get_checkpoint(
        self, job_id: str, *, principal_id: str,
    ) -> dict[str, Any] | None:
        def read() -> dict[str, Any] | None:
            with self._connect() as db:
                row = db.execute(
                    """SELECT c.checkpoint_json FROM sofia_job_checkpoints c
                       JOIN sofia_jobs j ON j.id=c.job_id
                       WHERE c.job_id=? AND c.principal_id=? AND j.principal_id=?""",
                    (job_id, principal_id, principal_id),
                ).fetchone()
            return json.loads(row["checkpoint_json"]) if row else None

        return await asyncio.to_thread(read)

    async def submit(self, task: str, *, principal_id: str | None = None,
                     payload: dict[str, Any] | None = None) -> dict[str, Any]:
        if not task.strip():
            raise ValueError("Task must not be empty")
        now, job_id = time.time(), str(uuid.uuid4())
        def write() -> dict[str, Any]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute(
                    "INSERT INTO sofia_jobs(id,status,task,principal_id,created_at,updated_at,payload_json) VALUES(?,?,?,?,?,?,?)",
                    (job_id, "queued", task, principal_id, now, now, json.dumps(payload or {})),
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
        value["payload"] = json.loads(value.pop("payload_json"))
        value["result"] = json.loads(value.pop("result_json")) if value["result_json"] else None
        value.pop("result_json")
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
        if not math.isfinite(lease_seconds) or lease_seconds <= 0:
            raise ValueError("lease_seconds must be a finite positive number")
        now = time.time()
        def write() -> dict[str, Any] | None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                # A crashed worker may leave a running row forever. Mark expired leases
                # as uncertain before polling, but never replay those jobs automatically.
                expired_rows = db.execute(
                    """SELECT id,principal_id,attempt_count FROM sofia_jobs
                       WHERE status='running' AND (lease_expires_at IS NULL OR lease_expires_at<=?)""",
                    (now,),
                ).fetchall()
                db.execute(
                    """UPDATE sofia_jobs SET status='failed',updated_at=?,lease_owner=NULL,
                       lease_expires_at=NULL,
                       error='Worker lease expired; execution outcome is uncertain. Manual reconciliation required; automatic replay blocked.',
                       failure_class='uncertain_side_effect'
                       WHERE status='running' AND (lease_expires_at IS NULL OR lease_expires_at<=?)""",
                    (now, now),
                )
                for expired in expired_rows:
                    if expired["principal_id"]:
                        db.execute(
                            """INSERT INTO sofia_job_attempts
                               (job_id,principal_id,attempt_number,event,failure_class,detail,created_at)
                               VALUES(?,?,?,?,?,?,?)""",
                            (
                                expired["id"], expired["principal_id"],
                                expired["attempt_count"], "lease_expired",
                                "uncertain_side_effect",
                                "Worker lease expired; outcome requires owner reconciliation.", now,
                            ),
                        )
                row = db.execute(
                    """SELECT id FROM sofia_jobs WHERE status='queued'
                       AND (next_attempt_at IS NULL OR next_attempt_at<=?)
                       ORDER BY created_at,id LIMIT 1""",
                    (now,),
                ).fetchone()
                if row is None:
                    # Persist expired-lease transitions even when there is no queued work.
                    db.commit()
                    return None
                cursor = db.execute(
                    """UPDATE sofia_jobs SET status='running',lease_owner=?,lease_expires_at=?,
                       updated_at=?,error=NULL,failure_class=NULL,next_attempt_at=NULL,
                       attempt_count=attempt_count+1
                       WHERE id=? AND status='queued'
                         AND (next_attempt_at IS NULL OR next_attempt_at<=?)""",
                    (worker_id, now + lease_seconds, now, row["id"], now),
                )
                owner = db.execute(
                    "SELECT principal_id,attempt_count FROM sofia_jobs WHERE id=?",
                    (row["id"],),
                ).fetchone()
                if cursor.rowcount == 1 and owner and owner["principal_id"]:
                    db.execute(
                        """INSERT INTO sofia_job_attempts
                           (job_id,principal_id,attempt_number,event,created_at)
                           VALUES(?,?,?,?,?)""",
                        (row["id"], owner["principal_id"], owner["attempt_count"], "started", now),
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
        if not math.isfinite(lease_seconds) or lease_seconds <= 0:
            raise ValueError("lease_seconds must be a finite positive number")
        now = time.time()
        def write() -> dict[str, Any] | None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    """SELECT status,lease_expires_at,next_attempt_at,principal_id,attempt_count
                       FROM sofia_jobs WHERE id=?""",
                    (job_id,),
                ).fetchone()
                if (
                    row is None or row["status"] != "queued"
                    or (row["next_attempt_at"] is not None and row["next_attempt_at"] > now)
                ):
                    if row is not None and row["status"] == "running":
                        expiry = row["lease_expires_at"]
                        if expiry is None or expiry <= now:
                            expired = db.execute(
                                """UPDATE sofia_jobs SET status='failed',updated_at=?,lease_owner=NULL,
                                   lease_expires_at=NULL,
                                   error='Worker lease expired; execution outcome is uncertain. Manual reconciliation required; automatic replay blocked.',
                                   failure_class='uncertain_side_effect'
                                   WHERE id=? AND status='running' AND lease_expires_at IS ?""",
                                (now, job_id, expiry),
                            )
                            if expired.rowcount == 1 and row["principal_id"]:
                                db.execute(
                                    """INSERT INTO sofia_job_attempts
                                       (job_id,principal_id,attempt_number,event,failure_class,detail,created_at)
                                       VALUES(?,?,?,?,?,?,?)""",
                                    (
                                        job_id, row["principal_id"], row["attempt_count"],
                                        "lease_expired", "uncertain_side_effect",
                                        "Worker lease expired; outcome requires owner reconciliation.", now,
                                    ),
                                )
                            db.commit()
                        else:
                            db.rollback()
                    else:
                        db.rollback()
                    return None
                cursor = db.execute(
                    """UPDATE sofia_jobs SET status='running',lease_owner=?,lease_expires_at=?,
                       updated_at=?,error=NULL,failure_class=NULL,next_attempt_at=NULL,
                       attempt_count=attempt_count+1
                       WHERE id=? AND status='queued'
                         AND (next_attempt_at IS NULL OR next_attempt_at<=?)""",
                    (worker_id, now + lease_seconds, now, job_id, now),
                )
                owner = db.execute(
                    "SELECT principal_id,attempt_count FROM sofia_jobs WHERE id=?",
                    (job_id,),
                ).fetchone()
                if cursor.rowcount == 1 and owner and owner["principal_id"]:
                    db.execute(
                        """INSERT INTO sofia_job_attempts
                           (job_id,principal_id,attempt_number,event,created_at)
                           VALUES(?,?,?,?,?)""",
                        (job_id, owner["principal_id"], owner["attempt_count"], "started", now),
                    )
                db.commit()
            return self.get_sync(job_id)
        return await asyncio.to_thread(write)

    async def heartbeat(self, job_id: str, *, worker_id: str, lease_seconds: float = 30) -> bool:
        if not math.isfinite(lease_seconds) or lease_seconds <= 0:
            raise ValueError("lease_seconds must be a finite positive number")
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

    async def finish(
        self, job_id: str, *, worker_id: str, result: Any = None,
        error: str | None = None, failure_class: str | None = None,
    ) -> bool:
        """Finish under the live lease; only explicitly safe failures are retried."""
        now = time.time()
        if failure_class not in {None, "retryable", "permanent_failure", "timeout", "uncertain_side_effect"}:
            raise ValueError("Unsupported failure classification")
        if error and failure_class is None:
            failure_class = "permanent_failure"

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    """SELECT attempt_count,cancel_requested_at FROM sofia_jobs
                       WHERE id=? AND status='running' AND lease_owner=? AND lease_expires_at>?""",
                    (job_id, worker_id, now),
                ).fetchone()
                if row is None:
                    db.rollback()
                    return False
                attempts = int(row["attempt_count"])
                retry = (
                    failure_class == "retryable"
                    and attempts < MAX_AUTOMATIC_ATTEMPTS
                    and row["cancel_requested_at"] is None
                )
                status = (
                    "cancelled" if row["cancel_requested_at"] is not None
                    else "queued" if retry
                    else "failed" if error
                    else "completed"
                )
                delay = RETRY_DELAYS_SECONDS[
                    min(max(0, attempts - 1), len(RETRY_DELAYS_SECONDS) - 1)
                ]
                cursor = db.execute(
                    """UPDATE sofia_jobs SET status=?,result_json=?,
                       error=CASE WHEN cancel_requested_at IS NOT NULL
                         THEN 'Cancellation requested; worker stopped' ELSE ? END,
                       failure_class=?,next_attempt_at=?,updated_at=?,
                       lease_owner=NULL,lease_expires_at=NULL
                       WHERE id=? AND status='running' AND lease_owner=? AND lease_expires_at>?""",
                    (
                        status, json.dumps(result, default=str) if result is not None else None,
                        error, failure_class, now + delay if retry else None, now,
                        job_id, worker_id, now,
                    ),
                )
                if cursor.rowcount == 1:
                    owner = db.execute(
                        "SELECT principal_id FROM sofia_jobs WHERE id=?",
                        (job_id,),
                    ).fetchone()
                    if owner and owner["principal_id"]:
                        event = "retry_scheduled" if retry else status
                        db.execute(
                            """INSERT INTO sofia_job_attempts
                               (job_id,principal_id,attempt_number,event,failure_class,detail,created_at)
                               VALUES(?,?,?,?,?,?,?)""",
                            (
                                job_id, owner["principal_id"], attempts, event,
                                failure_class, (error or "")[:1000], now,
                            ),
                        )
                db.commit()
                return cursor.rowcount == 1

        return await asyncio.to_thread(write)

    async def get_attempts(
        self, job_id: str, *, principal_id: str, limit: int = 100,
    ) -> list[dict[str, Any]]:
        bounded = max(1, min(limit, 200))

        def read() -> list[dict[str, Any]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT a.attempt_number,a.event,a.failure_class,a.detail,a.created_at
                       FROM sofia_job_attempts a JOIN sofia_jobs j ON j.id=a.job_id
                       WHERE a.job_id=? AND a.principal_id=? AND j.principal_id=?
                       ORDER BY a.id DESC LIMIT ?""",
                    (job_id, principal_id, principal_id, bounded),
                ).fetchall()
            return [dict(row) for row in reversed(rows)]

        return await asyncio.to_thread(read)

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
                    """UPDATE sofia_jobs SET status='queued',updated_at=?,error=NULL,failure_class=NULL,next_attempt_at=NULL,
                       lease_owner=NULL,lease_expires_at=NULL,cancel_requested_at=NULL,
                       reconciled_at=?,reconciled_by=?,reconciliation_note=?
                       WHERE id=? AND principal_id=? AND status='failed'
                         AND error LIKE 'Worker lease expired; execution outcome is uncertain.%'""",
                    (now, now, principal_id, note, job_id, principal_id),
                )
                if cursor.rowcount == 1:
                    db.execute(
                        """INSERT INTO sofia_job_attempts
                           (job_id,principal_id,attempt_number,event,detail,created_at)
                           SELECT id,principal_id,attempt_count,'reconciled_requeue',?,?
                           FROM sofia_jobs WHERE id=? AND principal_id=?""",
                        (note[:1000], now, job_id, principal_id),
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
