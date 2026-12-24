"""Durable, owner-scoped ledger for Sofia's autonomous development proposals.

This module deliberately separates discovering/planning work from executing mutations.
Proposals are approval-gated by default; workers can claim only approved queued tasks.
"""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any


class DevelopmentTaskError(RuntimeError):
    """Raised when a development task transition is not valid."""


class DevelopmentTaskStore:
    """SQLite-backed proposal and execution ledger for one Sofia host.

    Use a persistent volume for the database. Multi-host deployments should use a
    shared transactional database rather than a local SQLite file.
    """

    _STATUSES = ("proposed", "queued", "running", "completed", "failed", "rejected")

    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        self._initialize()

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    def _initialize(self) -> None:
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_development_tasks (
                    id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    source TEXT NOT NULL,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL,
                    risk TEXT NOT NULL CHECK(risk IN ('low','medium','high','critical')),
                    status TEXT NOT NULL CHECK(status IN
                        ('proposed','queued','running','completed','failed','rejected')),
                    requires_approval INTEGER NOT NULL,
                    idempotency_key TEXT,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    approved_at REAL,
                    approved_by TEXT,
                    lease_owner TEXT,
                    lease_expires_at REAL,
                    attempts INTEGER NOT NULL DEFAULT 0,
                    result_json TEXT,
                    error TEXT,
                    UNIQUE(owner_id, idempotency_key)
                )
            """)
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_development_patch_proposals (
                    task_id TEXT PRIMARY KEY,
                    owner_id TEXT NOT NULL,
                    artifact_sha256 TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    FOREIGN KEY(task_id) REFERENCES sofia_development_tasks(id)
                )
            """)
            db.execute("""
                CREATE INDEX IF NOT EXISTS sofia_dev_tasks_queue
                ON sofia_development_tasks(status, risk, created_at)
            """)
            db.execute("""
                CREATE INDEX IF NOT EXISTS sofia_dev_tasks_owner
                ON sofia_development_tasks(owner_id, created_at)
            """)

    @staticmethod
    def _decode(row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        value = dict(row)
        value["requires_approval"] = bool(value["requires_approval"])
        value["result"] = json.loads(value.pop("result_json")) if value["result_json"] else None
        return value

    def propose_sync(
        self,
        *,
        owner_id: str,
        source: str,
        title: str,
        description: str,
        risk: str = "medium",
        requires_approval: bool = True,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        if not owner_id.strip() or not source.strip() or not title.strip():
            raise ValueError("owner_id, source, and title must not be empty")
        if risk not in {"low", "medium", "high", "critical"}:
            raise ValueError("risk must be low, medium, high, or critical")
        if len(title) > 240 or len(description) > 20_000:
            raise ValueError("title or description exceeds its maximum length")
        now, task_id = time.time(), str(uuid.uuid4())
        status = "proposed" if requires_approval else "queued"
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if idempotency_key:
                existing = db.execute(
                    "SELECT * FROM sofia_development_tasks WHERE owner_id=? AND idempotency_key=?",
                    (owner_id, idempotency_key),
                ).fetchone()
                if existing is not None:
                    db.commit()
                    decoded = self._decode(existing)
                    assert decoded is not None
                    return decoded
            db.execute(
                """INSERT INTO sofia_development_tasks
                (id,owner_id,source,title,description,risk,status,requires_approval,
                 idempotency_key,created_at,updated_at)
                VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                (task_id, owner_id, source, title, description, risk, status,
                 int(requires_approval), idempotency_key, now, now),
            )
            row = db.execute(
                "SELECT * FROM sofia_development_tasks WHERE id=?", (task_id,)
            ).fetchone()
            db.commit()
        decoded = self._decode(row)
        assert decoded is not None
        return decoded

    async def propose(self, **kwargs: Any) -> dict[str, Any]:
        return await asyncio.to_thread(self.propose_sync, **kwargs)

    def approve_sync(self, task_id: str, *, owner_id: str, approved_by: str) -> dict[str, Any]:
        now = time.time()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute(
                "SELECT * FROM sofia_development_tasks WHERE id=? AND owner_id=?",
                (task_id, owner_id),
            ).fetchone()
            if row is None:
                db.rollback()
                raise KeyError(task_id)
            if row["status"] != "proposed":
                db.rollback()
                raise DevelopmentTaskError("Only proposed tasks can be approved")
            db.execute(
                """UPDATE sofia_development_tasks
                SET status='queued', approved_at=?, approved_by=?, updated_at=?
                WHERE id=? AND owner_id=? AND status='proposed'""",
                (now, approved_by, now, task_id, owner_id),
            )
            updated = db.execute(
                "SELECT * FROM sofia_development_tasks WHERE id=?", (task_id,)
            ).fetchone()
            db.commit()
        decoded = self._decode(updated)
        assert decoded is not None
        return decoded

    async def approve(self, task_id: str, *, owner_id: str, approved_by: str) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.approve_sync, task_id, owner_id=owner_id, approved_by=approved_by
        )

    def bind_patch_proposal_sync(
        self, task_id: str, *, owner_id: str, artifact_sha256: str
    ) -> str:
        """Bind one immutable patch artifact digest to an unapproved owner task."""
        import re

        if not re.fullmatch(r"[0-9a-f]{64}", artifact_sha256):
            raise ValueError("artifact_sha256 must be a lowercase SHA-256 digest")
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            task = db.execute(
                "SELECT status FROM sofia_development_tasks WHERE id=? AND owner_id=?",
                (task_id, owner_id),
            ).fetchone()
            if task is None:
                db.rollback()
                raise KeyError(task_id)
            if task["status"] != "proposed":
                db.rollback()
                raise DevelopmentTaskError("Patch artifact must be bound before task approval")
            existing = db.execute(
                "SELECT artifact_sha256 FROM sofia_development_patch_proposals "
                "WHERE task_id=? AND owner_id=?",
                (task_id, owner_id),
            ).fetchone()
            if existing is not None:
                db.commit()
                if existing["artifact_sha256"] != artifact_sha256:
                    raise DevelopmentTaskError("A different patch artifact is already bound")
                return artifact_sha256
            db.execute(
                """INSERT INTO sofia_development_patch_proposals
                (task_id, owner_id, artifact_sha256, created_at) VALUES(?,?,?,?)""",
                (task_id, owner_id, artifact_sha256, time.time()),
            )
            db.commit()
        return artifact_sha256

    async def bind_patch_proposal(
        self, task_id: str, *, owner_id: str, artifact_sha256: str
    ) -> str:
        return await asyncio.to_thread(
            self.bind_patch_proposal_sync,
            task_id,
            owner_id=owner_id,
            artifact_sha256=artifact_sha256,
        )

    def verify_patch_approval_sync(
        self, task_id: str, *, owner_id: str, approved_by: str,
        artifact_sha256: str,
    ) -> bool:
        """Verify owner approval is bound to this exact immutable patch artifact."""
        if not owner_id.strip() or not approved_by.strip():
            return False
        with self._connect() as db:
            row = db.execute(
                """SELECT t.status, t.approved_by, t.approved_at, p.artifact_sha256
                FROM sofia_development_tasks AS t
                JOIN sofia_development_patch_proposals AS p
                  ON p.task_id=t.id AND p.owner_id=t.owner_id
                WHERE t.id=? AND t.owner_id=?""",
                (task_id, owner_id),
            ).fetchone()
        return bool(
            row is not None
            and row["status"] in {"queued", "running"}
            and row["approved_at"] is not None
            and row["approved_by"] == approved_by
            and approved_by == owner_id
            and row["artifact_sha256"] == artifact_sha256
        )

    async def verify_patch_approval(
        self, task_id: str, *, owner_id: str, approved_by: str,
        artifact_sha256: str,
    ) -> bool:
        return await asyncio.to_thread(
            self.verify_patch_approval_sync,
            task_id,
            owner_id=owner_id,
            approved_by=approved_by,
            artifact_sha256=artifact_sha256,
        )

    def reject_sync(self, task_id: str, *, owner_id: str, rejected_by: str) -> dict[str, Any]:
        now = time.time()
        with self._connect() as db:
            cursor = db.execute(
                """UPDATE sofia_development_tasks SET status='rejected', approved_by=?,
                updated_at=? WHERE id=? AND owner_id=? AND status='proposed'""",
                (rejected_by, now, task_id, owner_id),
            )
            if cursor.rowcount != 1:
                row = db.execute(
                    "SELECT id FROM sofia_development_tasks WHERE id=? AND owner_id=?",
                    (task_id, owner_id),
                ).fetchone()
                if row is None:
                    raise KeyError(task_id)
                raise DevelopmentTaskError("Only proposed tasks can be rejected")
            row = db.execute(
                "SELECT * FROM sofia_development_tasks WHERE id=?", (task_id,)
            ).fetchone()
        decoded = self._decode(row)
        assert decoded is not None
        return decoded

    async def reject(self, task_id: str, *, owner_id: str, rejected_by: str) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.reject_sync, task_id, owner_id=owner_id, rejected_by=rejected_by
        )

    def claim_next_sync(self, *, worker_id: str, lease_seconds: float = 60) -> dict[str, Any] | None:
        if not worker_id.strip() or lease_seconds <= 0:
            raise ValueError("worker_id and a positive lease_seconds are required")
        now = time.time()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            # A crashed worker may safely relinquish its lease. The task remains queued;
            # execution adapters must still use idempotency_key for external side effects.
            db.execute(
                """UPDATE sofia_development_tasks
                SET status='queued', lease_owner=NULL, lease_expires_at=NULL, updated_at=?
                WHERE status='running' AND lease_expires_at < ?""",
                (now, now),
            )
            row = db.execute(
                """SELECT * FROM sofia_development_tasks
                WHERE status='queued'
                ORDER BY CASE risk WHEN 'critical' THEN 0 WHEN 'high' THEN 1
                    WHEN 'medium' THEN 2 ELSE 3 END, created_at ASC
                LIMIT 1"""
            ).fetchone()
            if row is None:
                db.commit()
                return None
            cursor = db.execute(
                """UPDATE sofia_development_tasks
                SET status='running', lease_owner=?, lease_expires_at=?,
                    attempts=attempts+1, updated_at=?
                WHERE id=? AND status='queued'""",
                (worker_id, now + lease_seconds, now, row["id"]),
            )
            if cursor.rowcount != 1:
                db.rollback()
                return None
            claimed = db.execute(
                "SELECT * FROM sofia_development_tasks WHERE id=?", (row["id"],)
            ).fetchone()
            db.commit()
        return self._decode(claimed)

    async def claim_next(self, *, worker_id: str, lease_seconds: float = 60) -> dict[str, Any] | None:
        return await asyncio.to_thread(
            self.claim_next_sync, worker_id=worker_id, lease_seconds=lease_seconds
        )

    def finish_sync(
        self, task_id: str, *, worker_id: str, result: dict[str, Any]
    ) -> dict[str, Any]:
        now = time.time()
        encoded = json.dumps(result, ensure_ascii=False, separators=(",", ":"))
        with self._connect() as db:
            cursor = db.execute(
                """UPDATE sofia_development_tasks
                SET status='completed', result_json=?, lease_owner=NULL,
                    lease_expires_at=NULL, updated_at=?
                WHERE id=? AND status='running' AND lease_owner=?""",
                (encoded, now, task_id, worker_id),
            )
            if cursor.rowcount != 1:
                raise DevelopmentTaskError("Task is not leased by this worker")
            row = db.execute(
                "SELECT * FROM sofia_development_tasks WHERE id=?", (task_id,)
            ).fetchone()
        decoded = self._decode(row)
        assert decoded is not None
        return decoded

    async def finish(self, task_id: str, *, worker_id: str, result: dict[str, Any]) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.finish_sync, task_id, worker_id=worker_id, result=result
        )

    def fail_sync(self, task_id: str, *, worker_id: str, error: str) -> dict[str, Any]:
        now = time.time()
        with self._connect() as db:
            cursor = db.execute(
                """UPDATE sofia_development_tasks
                SET status='failed', error=?, lease_owner=NULL,
                    lease_expires_at=NULL, updated_at=?
                WHERE id=? AND status='running' AND lease_owner=?""",
                (error[:4000], now, task_id, worker_id),
            )
            if cursor.rowcount != 1:
                raise DevelopmentTaskError("Task is not leased by this worker")
            row = db.execute(
                "SELECT * FROM sofia_development_tasks WHERE id=?", (task_id,)
            ).fetchone()
        decoded = self._decode(row)
        assert decoded is not None
        return decoded

    async def fail(self, task_id: str, *, worker_id: str, error: str) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.fail_sync, task_id, worker_id=worker_id, error=error
        )

    def list_sync(self, *, owner_id: str, limit: int = 50) -> list[dict[str, Any]]:
        if not 1 <= limit <= 200:
            raise ValueError("limit must be between 1 and 200")
        with self._connect() as db:
            rows = db.execute(
                """SELECT * FROM sofia_development_tasks WHERE owner_id=?
                ORDER BY created_at DESC LIMIT ?""",
                (owner_id, limit),
            ).fetchall()
        return [item for row in rows if (item := self._decode(row)) is not None]

    async def list(self, *, owner_id: str, limit: int = 50) -> list[dict[str, Any]]:
        return await asyncio.to_thread(self.list_sync, owner_id=owner_id, limit=limit)
