"""Transactional SQLite persistence for durable Sofia jobs."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any


class IdempotencyConflictError(ValueError):
    """Raised when an idempotency key is reused for a different request."""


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
            if "idempotency_key" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN idempotency_key TEXT")
            if "cancel_requested_at" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN cancel_requested_at REAL")
            if "reconciled_at" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciled_at REAL")
            if "reconciled_by" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciled_by TEXT")
            if "reconciliation_note" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciliation_note TEXT")
            if "checkpoint_json" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN checkpoint_json TEXT NOT NULL DEFAULT '{}'")
            db.execute("CREATE INDEX IF NOT EXISTS sofia_jobs_status_created ON sofia_jobs(status, created_at)")
            db.execute("CREATE UNIQUE INDEX IF NOT EXISTS sofia_jobs_owner_idempotency ON sofia_jobs(principal_id,idempotency_key) WHERE idempotency_key IS NOT NULL")

    async def submit(
        self, task: str, *, principal_id: str | None = None,
        payload: dict[str, Any] | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        if not task.strip():
            raise ValueError("Task must not be empty")
        if idempotency_key is not None:
            idempotency_key = idempotency_key.strip()
            if not idempotency_key or len(idempotency_key) > 128:
                raise ValueError("idempotency_key must contain 1 to 128 non-whitespace characters")
        now, job_id = time.time(), str(uuid.uuid4())
        payload_json = json.dumps(payload or {}, sort_keys=True, separators=(",", ":"))
        def write() -> dict[str, Any]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                if idempotency_key is not None and principal_id is not None:
                    existing = db.execute(
                        "SELECT id,task,payload_json FROM sofia_jobs WHERE principal_id=? AND idempotency_key=?",
                        (principal_id, idempotency_key),
                    ).fetchone()
                    if existing is not None:
                        if existing["task"] != task or existing["payload_json"] != payload_json:
                            db.rollback()
                            raise IdempotencyConflictError(
                                "idempotency_key was already used for a different job request"
                            )
                        db.commit()
                        return self.get_sync(existing["id"])
                db.execute(
                    """INSERT INTO sofia_jobs
                       (id,status,task,principal_id,created_at,updated_at,payload_json,idempotency_key)
                       VALUES(?,?,?,?,?,?,?,?)""",
                    (job_id, "queued", task, principal_id, now, now, payload_json, idempotency_key),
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
        value["checkpoint"] = json.loads(value.pop("checkpoint_json") or "{}")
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
        value["checkpoint"] = json.loads(value.pop("checkpoint_json") or "{}")
        value["result"] = json.loads(value.pop("result_json")) if value["result_json"] else None
        value.pop("result_json")
        return value

    async def get_owned(self, job_id: str, *, principal_id: str) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.get_owned_sync, job_id, principal_id=principal_id,
        )

    async def get(self, job_id: str) -> dict[str, Any]:
        return await asyncio.to_thread(self.get_sync, job_id)

    async def claim_next(
        self, *, worker_id: str, lease_seconds: float = 30,
        max_running_per_army: int = 4,
        max_reserved_budget_units: int = 100_000_000,
    ) -> dict[str, Any] | None:
        """Claim the oldest eligible job while applying owner/Army concurrency admission.

        Army jobs at their per-owner, per-Army running limit are skipped so other
        armies and ordinary jobs can make progress. Admission and lease acquisition
        happen in one IMMEDIATE transaction, so concurrent workers cannot overbook.
        Expired leases are marked uncertain and are never replayed automatically.
        """
        if not worker_id.strip():
            raise ValueError("worker_id must not be empty")
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        if not 1 <= max_running_per_army <= 64:
            raise ValueError("max_running_per_army must be between 1 and 64")
        if not 1 <= max_reserved_budget_units <= 100_000_000:
            raise ValueError("max_reserved_budget_units must be between 1 and 100000000")
        now = time.time()

        def write() -> dict[str, Any] | None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute(
                    """UPDATE sofia_jobs SET status='failed',updated_at=?,lease_owner=NULL,
                       lease_expires_at=NULL,
                       error='Worker lease expired; execution outcome is uncertain. Manual reconciliation required; automatic replay blocked.'
                       WHERE status='running' AND (lease_expires_at IS NULL OR lease_expires_at<=?)""",
                    (now, now),
                )
                running_rows = db.execute(
                    "SELECT principal_id,payload_json FROM sofia_jobs WHERE status='running'"
                ).fetchall()
                running_by_army: dict[tuple[str | None, str], int] = {}
                reserved_budget_by_owner: dict[str | None, int] = {}
                for running in running_rows:
                    try:
                        running_payload = json.loads(running["payload_json"] or "{}")
                    except (TypeError, json.JSONDecodeError):
                        continue
                    if running_payload.get("kind") != "army_execution":
                        continue
                    running_army = running_payload.get("army_id")
                    owner = running["principal_id"]
                    if isinstance(running_army, str) and running_army:
                        key = (owner, running_army)
                        running_by_army[key] = running_by_army.get(key, 0) + 1
                    reserved = running_payload.get("scheduler_budget_units", 0)
                    if isinstance(reserved, int) and not isinstance(reserved, bool) and reserved > 0:
                        reserved_budget_by_owner[owner] = reserved_budget_by_owner.get(owner, 0) + reserved

                candidates = db.execute(
                    "SELECT id,principal_id,payload_json FROM sofia_jobs "
                    "WHERE status='queued' ORDER BY created_at,id LIMIT 512"
                ).fetchall()
                selected_id: str | None = None
                for candidate in candidates:
                    try:
                        candidate_payload = json.loads(candidate["payload_json"] or "{}")
                    except (TypeError, json.JSONDecodeError):
                        candidate_payload = {}
                    if candidate_payload.get("kind") == "army_execution":
                        candidate_army = candidate_payload.get("army_id")
                        owner = candidate["principal_id"]
                        if isinstance(candidate_army, str) and candidate_army:
                            key = (owner, candidate_army)
                            configured_limit = candidate_payload.get(
                                "scheduler_max_concurrency", max_running_per_army,
                            )
                            if (
                                not isinstance(configured_limit, int)
                                or isinstance(configured_limit, bool)
                                or not 1 <= configured_limit <= 64
                            ):
                                configured_limit = max_running_per_army
                            if running_by_army.get(key, 0) >= min(
                                configured_limit, max_running_per_army,
                            ):
                                continue
                        reservation = candidate_payload.get("scheduler_budget_units", 0)
                        if (
                            not isinstance(reservation, int)
                            or isinstance(reservation, bool)
                            or reservation < 0
                            or reservation > max_reserved_budget_units
                        ):
                            continue
                        if reserved_budget_by_owner.get(owner, 0) + reservation > max_reserved_budget_units:
                            continue
                    selected_id = candidate["id"]
                    break

                if selected_id is None:
                    db.commit()
                    return None
                cursor = db.execute(
                    """UPDATE sofia_jobs SET status='running',lease_owner=?,lease_expires_at=?,
                       updated_at=?,error=NULL WHERE id=? AND status='queued'""",
                    (worker_id, now + lease_seconds, now, selected_id),
                )
                if cursor.rowcount != 1:
                    db.rollback()
                    return None
                db.commit()
            return self.get_sync(selected_id)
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
                cursor = db.execute(
                    """UPDATE sofia_jobs SET
                       status=CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE ? END,
                       result_json=?,error=CASE WHEN cancel_requested_at IS NOT NULL
                         THEN 'Cancellation requested; worker stopped' ELSE ? END,updated_at=?,
                       lease_owner=NULL,lease_expires_at=NULL
                       WHERE id=? AND status='running' AND lease_owner=? AND lease_expires_at>?""",
                    (status, json.dumps(result, default=str) if result is not None else None,
                     error, now, job_id, worker_id, now),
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


    async def checkpoint_execution_plan(
        self, job_id: str, *, worker_id: str, army_id: str,
        planned_steps: list[dict[str, str]],
    ) -> bool:
        """Persist the bounded agent roster once, fenced by the active lease."""
        if not army_id.strip() or len(planned_steps) > 4096:
            raise ValueError("army_id and at most 4096 planned steps are required")
        normalized: list[dict[str, str]] = []
        seen: set[str] = set()
        for item in planned_steps:
            step_id = item.get("step_id", "")
            if not step_id or len(step_id) > 256 or step_id in seen:
                raise ValueError("planned step IDs must be unique and at most 256 characters")
            seen.add(step_id)
            normalized.append({
                "step_id": step_id,
                "army_id": str(item.get("army_id", ""))[:256],
                "agent_id": str(item.get("agent_id", ""))[:256],
                "name": str(item.get("name", ""))[:200],
                "role": str(item.get("role", ""))[:100],
            })
        now = time.time()
        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT checkpoint_json FROM sofia_jobs WHERE id=? AND status='running' "
                    "AND lease_owner=? AND lease_expires_at>?",
                    (job_id, worker_id, now),
                ).fetchone()
                if row is None:
                    db.rollback()
                    return False
                checkpoint = json.loads(row["checkpoint_json"] or "{}")
                if checkpoint.get("army_id") not in (None, army_id):
                    db.rollback()
                    raise ValueError("Checkpoint Army identity does not match this job")
                previous = checkpoint.get("planned_steps")
                if previous is not None and previous != normalized:
                    db.rollback()
                    raise ValueError("Execution plan changed since this job was checkpointed")
                checkpoint.setdefault("version", 1)
                checkpoint["army_id"] = army_id
                checkpoint["planned_steps"] = normalized
                encoded = json.dumps(checkpoint, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                if len(encoded.encode("utf-8")) > 262144:
                    db.rollback()
                    raise ValueError("Army checkpoint exceeds 256 KiB")
                db.execute(
                    "UPDATE sofia_jobs SET checkpoint_json=?,updated_at=? WHERE id=? "
                    "AND status='running' AND lease_owner=? AND lease_expires_at>?",
                    (encoded, now, job_id, worker_id, now),
                )
                db.commit()
                return True
        return await asyncio.to_thread(write)

    async def checkpoint_step_started(
        self, job_id: str, *, worker_id: str, army_id: str, step_id: str,
    ) -> bool:
        """Persist an in-flight Army step under the active worker lease."""
        if not army_id.strip() or not step_id.strip() or len(step_id) > 256:
            raise ValueError("army_id and a step_id of at most 256 characters are required")
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT checkpoint_json FROM sofia_jobs WHERE id=? AND status='running' "
                    "AND lease_owner=? AND lease_expires_at>?",
                    (job_id, worker_id, now),
                ).fetchone()
                if row is None:
                    db.rollback()
                    return False
                checkpoint = json.loads(row["checkpoint_json"] or "{}")
                existing_army = checkpoint.get("army_id")
                if existing_army not in (None, army_id):
                    db.rollback()
                    raise ValueError("Checkpoint Army identity does not match this job")
                checkpoint.setdefault("version", 1)
                checkpoint["army_id"] = army_id
                completed = checkpoint.setdefault("completed", {})
                in_progress = checkpoint.setdefault("in_progress", [])
                if step_id in completed:
                    db.commit()
                    return True
                if step_id not in in_progress:
                    if len(in_progress) >= 4096:
                        db.rollback()
                        raise ValueError("Checkpoint in-progress step limit exceeded")
                    in_progress.append(step_id)
                encoded = json.dumps(checkpoint, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                if len(encoded.encode("utf-8")) > 262144:
                    db.rollback()
                    raise ValueError("Army checkpoint exceeds 256 KiB")
                db.execute(
                    "UPDATE sofia_jobs SET checkpoint_json=?,updated_at=? WHERE id=? "
                    "AND status='running' AND lease_owner=? AND lease_expires_at>?",
                    (encoded, now, job_id, worker_id, now),
                )
                db.commit()
                return True
        return await asyncio.to_thread(write)

    async def checkpoint_step_completed(
        self, job_id: str, *, worker_id: str, army_id: str, step_id: str,
        summary: str, completed: bool,
    ) -> bool:
        """Commit a bounded step receipt, fenced by the active worker lease."""
        if not army_id.strip() or not step_id.strip() or len(step_id) > 256:
            raise ValueError("army_id and a step_id of at most 256 characters are required")
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT checkpoint_json FROM sofia_jobs WHERE id=? AND status='running' "
                    "AND lease_owner=? AND lease_expires_at>?",
                    (job_id, worker_id, now),
                ).fetchone()
                if row is None:
                    db.rollback()
                    return False
                checkpoint = json.loads(row["checkpoint_json"] or "{}")
                if checkpoint.get("army_id") != army_id:
                    db.rollback()
                    raise ValueError("Checkpoint Army identity does not match this job")
                completed_steps = checkpoint.setdefault("completed", {})
                in_progress = checkpoint.setdefault("in_progress", [])
                if step_id not in in_progress and step_id not in completed_steps:
                    db.rollback()
                    return False
                receipt = {
                    "summary": str(summary)[:3000],
                    "completed": bool(completed),
                }
                previous = completed_steps.get(step_id)
                if previous is not None and previous != receipt:
                    db.rollback()
                    raise ValueError("A completed Army step receipt cannot be overwritten")
                completed_steps[step_id] = receipt
                checkpoint["in_progress"] = [item for item in in_progress if item != step_id]
                if len(completed_steps) > 4096:
                    db.rollback()
                    raise ValueError("Checkpoint completed step limit exceeded")
                encoded = json.dumps(checkpoint, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                if len(encoded.encode("utf-8")) > 262144:
                    db.rollback()
                    raise ValueError("Army checkpoint exceeds 256 KiB")
                db.execute(
                    "UPDATE sofia_jobs SET checkpoint_json=?,updated_at=? WHERE id=? "
                    "AND status='running' AND lease_owner=? AND lease_expires_at>?",
                    (encoded, now, job_id, worker_id, now),
                )
                db.commit()
                return True
        return await asyncio.to_thread(write)


    def recovery_view_sync(self, job_id: str, *, principal_id: str) -> dict[str, Any]:
        """Return a bounded, read-only recovery view without task payload or raw results."""
        job = self.get_owned_sync(job_id, principal_id=principal_id)
        checkpoint = job.get("checkpoint") or {}
        completed = checkpoint.get("completed")
        completed = completed if isinstance(completed, dict) else {}
        planned = checkpoint.get("planned_steps")
        planned = planned if isinstance(planned, list) else []
        in_progress = checkpoint.get("in_progress")
        in_progress = in_progress if isinstance(in_progress, list) else []
        steps = []
        for step_id, receipt in completed.items():
            if not isinstance(step_id, str) or not isinstance(receipt, dict):
                continue
            steps.append({
                "step_id": step_id[:256],
                "state": "completed" if receipt.get("completed") is True else "agent_failed",
                "summary": str(receipt.get("summary", ""))[:3000],
            })
        uncertain = [
            item[:256] for item in in_progress
            if isinstance(item, str)
        ]
        eligible = (
            job["status"] == "failed"
            and isinstance(job.get("error"), str)
            and job["error"].startswith(
                "Worker lease expired; execution outcome is uncertain."
            )
        )
        if job["status"] == "failed" and uncertain:
            classification = "needs_reconciliation"
        elif job["status"] == "completed":
            classification = "completed"
        elif job["status"] in {"failed", "cancelled"}:
            classification = job["status"]
        elif job["status"] == "running":
            classification = "running"
        else:
            classification = "queued"
        history = checkpoint.get("reconciliation_history")
        history = history if isinstance(history, list) else []
        safe_history = []
        for item in history[-64:]:
            if not isinstance(item, dict):
                continue
            safe_history.append({
                "principal_id": str(item.get("principal_id", ""))[:256],
                "at": item.get("at"),
                "confirmed_no_side_effect": item.get("confirmed_no_side_effect") is True,
                "note": str(item.get("note", ""))[:2000],
            })
        step_states = []
        for item in planned[:4096]:
            if not isinstance(item, dict) or not isinstance(item.get("step_id"), str):
                continue
            step_id = item["step_id"]
            receipt = completed.get(step_id)
            if isinstance(receipt, dict):
                state = "completed" if receipt.get("completed") is True else "agent_failed"
            elif step_id in uncertain:
                state = "uncertain" if job["status"] == "failed" else "in_progress"
            else:
                state = "not_started"
            step_states.append({
                "step_id": step_id[:256],
                "army_id": str(item.get("army_id", ""))[:256],
                "agent_id": str(item.get("agent_id", ""))[:256],
                "name": str(item.get("name", ""))[:200],
                "role": str(item.get("role", ""))[:100],
                "state": state,
                "summary": str(receipt.get("summary", ""))[:3000] if isinstance(receipt, dict) else None,
            })
        return {
            "id": job_id,
            "status": job["status"],
            "classification": classification,
            "army_id": str(checkpoint.get("army_id", ""))[:256] or None,
            "checkpoint_version": checkpoint.get("version", 1),
            "agent_steps": step_states,
            "completed_steps": steps[:4096],
            "uncertain_steps": uncertain[:4096],
            "reconciliation_history": safe_history,
            "eligible_for_requeue": bool(eligible),
        }

    async def recovery_view(self, job_id: str, *, principal_id: str) -> dict[str, Any]:
        return await asyncio.to_thread(
            self.recovery_view_sync, job_id, principal_id=principal_id,
        )

    async def requeue_after_reconciliation(
        self, job_id: str, *, principal_id: str, confirmed_no_side_effect: bool,
        reconciliation_note: str,
    ) -> bool:
        """Explicitly requeue an interrupted job only after owner reconciliation."""
        note = reconciliation_note.strip()
        if not confirmed_no_side_effect:
            raise ValueError("Explicit no-side-effect confirmation is required")
        if len(note) < 12 or len(note) > 2000:
            raise ValueError("A reconciliation note must contain 12 to 2000 characters")
        now = time.time()
        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT checkpoint_json FROM sofia_jobs WHERE id=? AND principal_id=? "
                    "AND status='failed' AND error LIKE "
                    "'Worker lease expired; execution outcome is uncertain.%'",
                    (job_id, principal_id),
                ).fetchone()
                if row is None:
                    db.rollback()
                    return False
                checkpoint = json.loads(row["checkpoint_json"] or "{}")
                # The owner explicitly reconciles every in-flight step before this
                # requeue. Completed receipts remain and are skipped on continuation.
                checkpoint["in_progress"] = []
                history = checkpoint.setdefault("reconciliation_history", [])
                if len(history) >= 64:
                    db.rollback()
                    raise ValueError("Army reconciliation history limit exceeded")
                history.append({
                    "principal_id": principal_id,
                    "at": now,
                    "confirmed_no_side_effect": True,
                    "note": note,
                })
                encoded = json.dumps(checkpoint, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                if len(encoded.encode("utf-8")) > 262144:
                    db.rollback()
                    raise ValueError("Army checkpoint exceeds 256 KiB")
                cursor = db.execute(
                    """UPDATE sofia_jobs SET status='queued',updated_at=?,error=NULL,
                       lease_owner=NULL,lease_expires_at=NULL,cancel_requested_at=NULL,
                       checkpoint_json=?,reconciled_at=?,reconciled_by=?,reconciliation_note=?
                       WHERE id=? AND principal_id=? AND status='failed'""",
                    (now, encoded, now, principal_id, note, job_id, principal_id),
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
