"""Transactional SQLite persistence for durable Sofia jobs."""
from __future__ import annotations

import asyncio
import json
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any


class SQLiteJobStore:
    """Single-host durable job store using SQLite transactions and worker leases.

    Place the database on a persistent Railway volume. For multi-host workers use
    a shared transactional database service rather than a local SQLite file.
    """
    def __init__(self, database: str, *, max_running_per_owner: int = 8) -> None:
        if not isinstance(max_running_per_owner, int) or isinstance(max_running_per_owner, bool) or max_running_per_owner < 1:
            raise ValueError("max_running_per_owner must be a positive integer")
        self.max_running_per_owner = max_running_per_owner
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
            if "execution_principal_id" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN execution_principal_id TEXT")
            if "capability_scope" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN capability_scope TEXT NOT NULL DEFAULT 'default'")
            if "cancel_requested_at" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN cancel_requested_at REAL")
            if "reconciled_at" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciled_at REAL")
            if "reconciled_by" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciled_by TEXT")
            if "reconciliation_note" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN reconciliation_note TEXT")
            if "retry_safe" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN retry_safe INTEGER NOT NULL DEFAULT 0")
            if "max_attempts" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 1")
            if "attempt_count" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0")
            if "next_attempt_at" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN next_attempt_at REAL")
            if "timeout_seconds" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN timeout_seconds REAL")
            if "priority" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0")
            if "required_labels_json" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN required_labels_json TEXT NOT NULL DEFAULT '[]'")
            if "resource_requirements_json" not in columns:
                db.execute("ALTER TABLE sofia_jobs ADD COLUMN resource_requirements_json TEXT NOT NULL DEFAULT '{}'") 
            db.execute("CREATE TABLE IF NOT EXISTS sofia_job_resource_reservations (job_id TEXT PRIMARY KEY REFERENCES sofia_jobs(id) ON DELETE CASCADE, worker_id TEXT NOT NULL, resources_json TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('active','uncertain')), created_at REAL NOT NULL, updated_at REAL NOT NULL)")
            db.execute("CREATE INDEX IF NOT EXISTS sofia_job_resource_reservations_worker ON sofia_job_resource_reservations(worker_id,state)")
            db.execute("CREATE INDEX IF NOT EXISTS sofia_jobs_priority_created ON sofia_jobs(status, priority DESC, created_at, id)")
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_job_dependencies (
                    job_id TEXT NOT NULL REFERENCES sofia_jobs(id) ON DELETE CASCADE,
                    depends_on_job_id TEXT NOT NULL REFERENCES sofia_jobs(id) ON DELETE CASCADE,
                    PRIMARY KEY(job_id, depends_on_job_id),
                    CHECK(job_id <> depends_on_job_id)
                )
            """)
            db.execute("CREATE INDEX IF NOT EXISTS sofia_job_dependencies_parent ON sofia_job_dependencies(depends_on_job_id)")

    async def submit(self, task: str, *, principal_id: str | None = None,
                     payload: dict[str, Any] | None = None, retry_safe: bool = False,
                     max_attempts: int = 1, timeout_seconds: float | None = None,
                     priority: int = 0, required_labels: tuple[str, ...] | list[str] = (),
                     resource_requirements: dict[str, int] | None = None) -> dict[str, Any]:
        if not isinstance(retry_safe, bool):
            raise ValueError("retry_safe must be a boolean")
        if not isinstance(max_attempts, int) or isinstance(max_attempts, bool) or not 1 <= max_attempts <= 10:
            raise ValueError("max_attempts must be between 1 and 10")
        if max_attempts > 1 and not retry_safe:
            raise ValueError("automatic retries require explicit retry_safe=True")
        if timeout_seconds is not None and (
            not isinstance(timeout_seconds, (int, float)) or isinstance(timeout_seconds, bool)
            or not 0.1 <= timeout_seconds <= 86400
        ):
            raise ValueError("timeout_seconds must be between 0.1 and 86400")
        if not task.strip():
            raise ValueError("Task must not be empty")
        if not isinstance(priority, int) or isinstance(priority, bool) or not -100 <= priority <= 100:
            raise ValueError("priority must be an integer between -100 and 100")
        labels = self._normalize_labels(required_labels)
        resources = self._normalize_resources(resource_requirements)
        now, job_id = time.time(), str(uuid.uuid4())
        def write() -> dict[str, Any]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute(
                    """INSERT INTO sofia_jobs
                       (id,status,task,principal_id,created_at,updated_at,payload_json,
                        retry_safe,max_attempts,timeout_seconds,priority,required_labels_json,resource_requirements_json)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (job_id, "queued", task, principal_id, now, now, json.dumps(payload or {}),
                     int(retry_safe), max_attempts, timeout_seconds, priority, json.dumps(labels),
                     json.dumps(resources, sort_keys=True)),
                )
                db.commit()
            return self.get_sync(job_id)
        return await asyncio.to_thread(write)

    async def submit_many(self, jobs: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Insert a batch atomically so a team is never half-enqueued."""
        if not jobs:
            return []
        prepared: list[tuple[Any, ...]] = []
        task_keys: dict[str, int] = {}
        for item in jobs:
            task = item.get("task")
            if not isinstance(task, str) or not task.strip():
                raise ValueError("Every job must have a non-empty task")
            payload = item.get("payload") or {}
            if not isinstance(payload, dict):
                raise ValueError("Job payload must be an object")
            execution_principal_id = item.get("execution_principal_id")
            capability_scope = item.get("capability_scope", "default")
            if execution_principal_id is not None and (
                not isinstance(execution_principal_id, str) or not execution_principal_id.strip()
            ):
                raise ValueError("execution_principal_id must be a non-empty string")
            if not isinstance(capability_scope, str) or not capability_scope.strip():
                raise ValueError("capability_scope must be a non-empty string")
            task_key = item.get("task_key")
            dependencies = item.get("depends_on") or ()
            if task_key is not None:
                if not isinstance(task_key, str) or not task_key.strip() or task_key in task_keys:
                    raise ValueError("task_key values must be unique non-empty strings")
                task_keys[task_key] = len(prepared)
            if not isinstance(dependencies, (list, tuple)) or any(
                not isinstance(value, str) or not value.strip() for value in dependencies
            ):
                raise ValueError("depends_on must contain non-empty task keys")
            prepared.append((
                task, item.get("principal_id"), execution_principal_id, capability_scope,
                json.dumps(payload, separators=(",", ":"), default=str), task_key, tuple(dependencies),
                item.get("retry_safe", False), item.get("max_attempts", 1),
                item.get("timeout_seconds"),
                item.get("priority", 0), self._normalize_labels(item.get("required_labels", ())),
                self._normalize_resources(item.get("resource_requirements")),
            ))

        for item in prepared:
            (_task, _principal, _execution, _scope, _payload, task_key, dependencies,
             retry_safe, max_attempts, timeout_seconds, priority, _required_labels, _resources) = item
            if not isinstance(priority, int) or isinstance(priority, bool) or not -100 <= priority <= 100:
                raise ValueError("priority must be an integer between -100 and 100")
            if not isinstance(retry_safe, bool):
                raise ValueError("retry_safe must be a boolean")
            if not isinstance(max_attempts, int) or isinstance(max_attempts, bool) or not 1 <= max_attempts <= 10:
                raise ValueError("max_attempts must be between 1 and 10")
            if max_attempts > 1 and not retry_safe:
                raise ValueError("automatic retries require explicit retry_safe=True")
            if timeout_seconds is not None and (
                not isinstance(timeout_seconds, (int, float)) or isinstance(timeout_seconds, bool)
                or not 0.1 <= timeout_seconds <= 86400
            ):
                raise ValueError("timeout_seconds must be between 0.1 and 86400")
            if dependencies and task_key is None:
                raise ValueError("tasks with dependencies must define task_key")
            if len(dependencies) != len(set(dependencies)) or (task_key and task_key in dependencies):
                raise ValueError("task dependencies must be unique and cannot include self")
            if set(dependencies) - set(task_keys):
                raise ValueError("task dependency references an unknown task_key")
        graph = {item[5]: item[6] for item in prepared if item[5] is not None}
        visiting: set[str] = set()
        visited: set[str] = set()
        def visit(key: str) -> None:
            if key in visiting:
                raise ValueError("task dependency graph contains a cycle")
            if key in visited:
                return
            visiting.add(key)
            for dependency in graph.get(key, ()):
                visit(dependency)
            visiting.remove(key)
            visited.add(key)
        for key in graph:
            visit(key)

        owner_by_key = {item[5]: item[1] for item in prepared if item[5] is not None}
        for item in prepared:
            principal, dependencies = item[1], item[6]
            if any(owner_by_key.get(dependency) != principal for dependency in dependencies):
                raise ValueError("dependencies cannot cross owner boundaries")

        now = time.time()
        identifiers = [str(uuid.uuid4()) for _ in prepared]

        def write() -> list[dict[str, Any]]:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.executemany(
                    """INSERT INTO sofia_jobs
                       (id,status,task,principal_id,execution_principal_id,capability_scope,
                        created_at,updated_at,payload_json,retry_safe,max_attempts,timeout_seconds,priority,required_labels_json,resource_requirements_json)
                       VALUES(?,'queued',?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    [
                        (job_id, item[0], item[1], item[2], item[3], now, now, item[4],
                         int(item[7]), item[8], item[9], item[10], json.dumps(item[11]), json.dumps(item[12], sort_keys=True))
                        for job_id, item in zip(identifiers, prepared, strict=True)
                    ],
                )
                dependency_rows = []
                for job_id, item in zip(identifiers, prepared, strict=True):
                    for dependency_key in item[6]:
                        dependency_rows.append((job_id, identifiers[task_keys[dependency_key]]))
                if dependency_rows:
                    db.executemany(
                        "INSERT INTO sofia_job_dependencies(job_id,depends_on_job_id) VALUES(?,?)",
                        dependency_rows,
                    )
                db.commit()
            return [self.get_sync(job_id) for job_id in identifiers]

        return await asyncio.to_thread(write)

    def get_sync(self, job_id: str) -> dict[str, Any]:
        with self._connect() as db:
            row = db.execute("SELECT * FROM sofia_jobs WHERE id=?", (job_id,)).fetchone()
        if row is None:
            raise KeyError(job_id)
        value = dict(row)
        value["payload"] = json.loads(value.pop("payload_json"))
        value["resource_requirements"] = json.loads(value.pop("resource_requirements_json") or "{}")
        value["result"] = json.loads(value.pop("result_json")) if value["result_json"] else None
        value.pop("result_json")
        return value

    async def get(self, job_id: str) -> dict[str, Any]:
        return await asyncio.to_thread(self.get_sync, job_id)

    @staticmethod
    def _normalize_resources(resources: Any) -> dict[str, int]:
        from .resource_pool import ResourceVector
        if resources is None:
            return ResourceVector().as_dict()
        if not isinstance(resources, dict):
            raise ValueError("resource_requirements must be an object")
        return ResourceVector.from_mapping(resources).as_dict()

    @staticmethod
    def _normalize_labels(labels: Any) -> tuple[str, ...]:
        if not isinstance(labels, (list, tuple, set, frozenset)):
            raise ValueError("resource labels must be a list or tuple")
        # Validate before de-duplicating: set(labels) would otherwise leak a
        # TypeError for unhashable values such as nested lists or dictionaries.
        raw_values = tuple(labels)
        if len(raw_values) > 32 or any(
            not isinstance(value, str) or not value.strip() or len(value) > 64
            for value in raw_values
        ):
            raise ValueError("resource labels must contain up to 32 non-empty strings of at most 64 characters")
        return tuple(sorted(set(raw_values)))

    @staticmethod
    def _reserve_resources_in_transaction(
        db: sqlite3.Connection, job_id: str, resource_pool_id: str, capacity: Any, now: float,
    ) -> bool:
        from .resource_pool import ResourceVector
        row = db.execute(
            "SELECT resource_requirements_json FROM sofia_jobs WHERE id=? AND status='queued'",
            (job_id,),
        ).fetchone()
        if row is None:
            return False
        request = ResourceVector.from_mapping(json.loads(row["resource_requirements_json"] or "{}"))
        if not request.fits(capacity):
            return False
        rows = db.execute(
            "SELECT resources_json FROM sofia_job_resource_reservations WHERE worker_id=?",
            (resource_pool_id,),
        ).fetchall()
        used = ResourceVector()
        for item in rows:
            used = used + ResourceVector.from_mapping(json.loads(item["resources_json"]))
        if not (used + request).fits(capacity):
            return False
        db.execute(
            """INSERT INTO sofia_job_resource_reservations
               (job_id,worker_id,resources_json,state,created_at,updated_at)
               VALUES(?,?,?,'active',?,?)""",
            (job_id, resource_pool_id, json.dumps(request.as_dict(), sort_keys=True), now, now),
        )
        return True

    async def claim_next(self, *, worker_id: str, lease_seconds: float = 30,
                         worker_labels: tuple[str, ...] | list[str] = (),
                         worker_capacity: Any = None,
                         resource_pool_id: str | None = None) -> dict[str, Any] | None:
        """Claim the highest-priority job compatible with this worker's resource labels."""
        if not worker_id.strip():
            raise ValueError("worker_id must not be empty")
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        available_labels = json.dumps(self._normalize_labels(worker_labels))
        from .resource_pool import ResourceVector
        capacity = worker_capacity if worker_capacity is not None else ResourceVector()
        if not isinstance(capacity, ResourceVector):
            raise ValueError("worker_capacity must be a ResourceVector")
        pool_id = resource_pool_id or worker_id
        if not isinstance(pool_id, str) or not pool_id.strip():
            raise ValueError("resource_pool_id must be a non-empty string")
        now = time.time()
        def write() -> dict[str, Any] | None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                # A crashed worker may leave a running row forever. Mark expired leases
                # as uncertain before polling, but never replay those jobs automatically.
                db.execute(
                    """UPDATE sofia_job_resource_reservations SET state='uncertain',updated_at=?
                       WHERE state='active' AND job_id IN (
                         SELECT id FROM sofia_jobs WHERE status='running'
                           AND (lease_expires_at IS NULL OR lease_expires_at<=?)
                       )""", (now, now),
                )
                db.execute(
                    """UPDATE sofia_jobs SET status='failed',updated_at=?,lease_owner=NULL,
                       lease_expires_at=NULL,
                       error='Worker lease expired; execution outcome is uncertain. Manual reconciliation required; automatic replay blocked.'
                       WHERE status='running' AND (lease_expires_at IS NULL OR lease_expires_at<=?)""",
                    (now, now),
                )
                # Mark descendants of failed/cancelled prerequisites as failed instead
                # of leaving them queued forever.
                while True:
                    blocked = db.execute(
                        """UPDATE sofia_jobs SET status='failed',updated_at=?,
                           error='Dependency failed or was cancelled; execution blocked.'
                           WHERE status='queued' AND id IN (
                             SELECT d.job_id FROM sofia_job_dependencies d
                             JOIN sofia_jobs p ON p.id=d.depends_on_job_id
                             WHERE p.status IN ('failed','cancelled')
                           )""", (now,)
                    )
                    if blocked.rowcount == 0:
                        break
                candidates = db.execute(
                    """SELECT j.id,j.priority,j.created_at,
                         (SELECT COUNT(*) FROM sofia_jobs active
                          WHERE active.status='running'
                            AND active.principal_id IS j.principal_id) AS owner_running
                       FROM sofia_jobs j
                       WHERE j.status='queued'
                         AND (j.next_attempt_at IS NULL OR j.next_attempt_at<=?)
                         AND (SELECT COUNT(*) FROM sofia_jobs active
                              WHERE active.status='running'
                                AND active.principal_id IS j.principal_id) < ?
                         AND NOT EXISTS (
                           SELECT 1 FROM sofia_job_dependencies d
                           JOIN sofia_jobs p ON p.id=d.depends_on_job_id
                           WHERE d.job_id=j.id AND p.status<>'completed'
                         )
                         AND NOT EXISTS (
                           SELECT 1 FROM json_each(j.required_labels_json) required
                           WHERE NOT EXISTS (
                             SELECT 1 FROM json_each(?) available WHERE available.value=required.value
                           )
                         )
                       ORDER BY owner_running ASC,priority DESC,created_at ASC,j.id ASC""",
                    (now, self.max_running_per_owner, available_labels)
                ).fetchall()
                selected_id = None
                for candidate in candidates:
                    if not self._reserve_resources_in_transaction(
                        db, candidate["id"], pool_id, capacity, now,
                    ):
                        continue
                    cursor = db.execute(
                        """UPDATE sofia_jobs SET status='running',lease_owner=?,lease_expires_at=?,
                           updated_at=?,error=NULL,attempt_count=attempt_count+1
                           WHERE id=? AND status='queued'""",
                        (worker_id, now + lease_seconds, now, candidate["id"]),
                    )
                    if cursor.rowcount == 1:
                        selected_id = candidate["id"]
                        break
                    db.execute("DELETE FROM sofia_job_resource_reservations WHERE job_id=? AND state='active'",
                               (candidate["id"],))
                if selected_id is None:
                    db.commit()
                    return None
                db.commit()

            return self.get_sync(selected_id)
        return await asyncio.to_thread(write)

    async def claim(self, job_id: str, *, worker_id: str, lease_seconds: float = 30,
                    worker_labels: tuple[str, ...] | list[str] = (),
                    worker_capacity: Any = None,
                    resource_pool_id: str | None = None) -> dict[str, Any] | None:
        if not worker_id.strip():
            raise ValueError("worker_id must not be empty")
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        available_labels = set(self._normalize_labels(worker_labels))
        from .resource_pool import ResourceVector
        capacity = worker_capacity if worker_capacity is not None else ResourceVector()
        if not isinstance(capacity, ResourceVector):
            raise ValueError("worker_capacity must be a ResourceVector")
        pool_id = resource_pool_id or worker_id
        if not isinstance(pool_id, str) or not pool_id.strip():
            raise ValueError("resource_pool_id must be a non-empty string")
        now = time.time()
        def write() -> dict[str, Any] | None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute("SELECT status,lease_expires_at,next_attempt_at,required_labels_json FROM sofia_jobs WHERE id=?", (job_id,)).fetchone()
                if row is not None and row["status"] == "queued":
                    required_labels = set(json.loads(row["required_labels_json"] or "[]"))
                    if not required_labels.issubset(available_labels):
                        db.rollback()
                        return None
                    if row["next_attempt_at"] is not None and row["next_attempt_at"] > now:
                        db.rollback()
                        return None
                    blocked = db.execute(
                        """SELECT 1 FROM sofia_job_dependencies d
                           JOIN sofia_jobs p ON p.id=d.depends_on_job_id
                           WHERE d.job_id=? AND p.status IN ('failed','cancelled') LIMIT 1""",
                        (job_id,),
                    ).fetchone()
                    waiting = db.execute(
                        """SELECT 1 FROM sofia_job_dependencies d
                           JOIN sofia_jobs p ON p.id=d.depends_on_job_id
                           WHERE d.job_id=? AND p.status<>'completed' LIMIT 1""",
                        (job_id,),
                    ).fetchone()
                    if blocked:
                        db.execute(
                            "UPDATE sofia_jobs SET status='failed',updated_at=?,error='Dependency failed or was cancelled; execution blocked.' WHERE id=? AND status='queued'",
                            (now, job_id),
                        )
                        db.commit()
                        return None
                    if waiting:
                        db.rollback()
                        return None
                if row is not None and row["status"] == "queued":
                    owner_running = db.execute(
                        "SELECT COUNT(*) FROM sofia_jobs WHERE status='running' AND principal_id IS (SELECT principal_id FROM sofia_jobs WHERE id=?)",
                        (job_id,),
                    ).fetchone()[0]
                    if owner_running >= self.max_running_per_owner:
                        db.rollback()
                        return None
                if row is None or row["status"] != "queued":
                    if row is not None and row["status"] == "running":
                        expiry = row["lease_expires_at"]
                        if expiry is None or expiry <= now:
                            db.execute(
                                """UPDATE sofia_job_resource_reservations SET state='uncertain',updated_at=?
                                   WHERE job_id=? AND state='active'""", (now, job_id),
                            )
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
                if not self._reserve_resources_in_transaction(
                    db, job_id, pool_id, capacity, now,
                ):
                    db.rollback()
                    return None
                cursor = db.execute(
                    """UPDATE sofia_jobs SET status='running',lease_owner=?,lease_expires_at=?,
                       updated_at=?,error=NULL,attempt_count=attempt_count+1 WHERE id=? AND status='queued'""",
                    (worker_id, now + lease_seconds, now, job_id),
                )
                if cursor.rowcount != 1:
                    db.execute("DELETE FROM sofia_job_resource_reservations WHERE job_id=? AND state='active'", (job_id,))
                    db.rollback()
                    return None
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
                     error: str | None = None, retryable: bool = False) -> bool:
        now = time.time()
        status = "failed" if error else "completed"
        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    """SELECT retry_safe,max_attempts,attempt_count,cancel_requested_at
                       FROM sofia_jobs WHERE id=? AND status='running'
                       AND lease_owner=? AND lease_expires_at>?""",
                    (job_id, worker_id, now),
                ).fetchone()
                if row is None:
                    db.rollback()
                    return False
                should_retry = bool(
                    error and retryable and row["retry_safe"]
                    and row["attempt_count"] < row["max_attempts"]
                    and row["cancel_requested_at"] is None
                )
                if should_retry:
                    delay = min(60.0, 2.0 ** max(0, row["attempt_count"] - 1))
                    cursor = db.execute(
                        """UPDATE sofia_jobs SET status='queued',updated_at=?,error=?,result_json=NULL,
                           lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=?
                           WHERE id=? AND status='running' AND lease_owner=?""",
                        (now, error, now + delay, job_id, worker_id),
                    )
                else:
                    cursor = db.execute(
                        """UPDATE sofia_jobs SET
                           status=CASE WHEN cancel_requested_at IS NOT NULL THEN 'cancelled' ELSE ? END,
                           result_json=?,error=CASE WHEN cancel_requested_at IS NOT NULL
                             THEN 'Cancellation requested; worker stopped' ELSE ? END,updated_at=?,
                           lease_owner=NULL,lease_expires_at=NULL,next_attempt_at=NULL
                           WHERE id=? AND status='running' AND lease_owner=? AND lease_expires_at>?""",
                        (status, json.dumps(result, default=str) if result is not None else None,
                         error, now, job_id, worker_id, now),
                    )
                if cursor.rowcount == 1:
                    db.execute(
                        "DELETE FROM sofia_job_resource_reservations WHERE job_id=? AND state='active'",
                        (job_id,),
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
                if cursor.rowcount == 1:
                    db.execute(
                        "DELETE FROM sofia_job_resource_reservations WHERE job_id=? AND state='uncertain'",
                        (job_id,),
                    )
                db.commit()
                return cursor.rowcount == 1
        return await asyncio.to_thread(write)


    async def list_team(self, *, principal_id: str, team_id: str) -> list[dict[str, Any]]:
        """Return every job belonging to one owner-scoped team."""
        def read() -> list[dict[str, Any]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT id FROM sofia_jobs
                       WHERE principal_id=? AND json_extract(payload_json, '$.team_id')=?
                       ORDER BY created_at,id""",
                    (principal_id, team_id),
                ).fetchall()
            return [self.get_sync(row["id"]) for row in rows]
        return await asyncio.to_thread(read)

    async def dependency_status(
        self, *, principal_id: str, job_ids: list[str],
    ) -> dict[str, dict[str, Any]]:
        """Return dependency readiness for owner-scoped jobs without exposing other owners."""
        owner = principal_id.strip()
        if not owner:
            raise ValueError("principal_id is required")
        if not job_ids:
            return {}
        if len(job_ids) > 500:
            raise ValueError("dependency status query is limited to 500 jobs")
        identifiers = tuple(dict.fromkeys(job_ids))
        placeholders = ",".join("?" for _ in identifiers)

        def read() -> dict[str, dict[str, Any]]:
            with self._connect() as db:
                rows = db.execute(
                    f"""SELECT child.id AS job_id, parent.status AS dependency_status
                        FROM sofia_jobs AS child
                        JOIN sofia_job_dependencies AS dep ON dep.job_id=child.id
                        JOIN sofia_jobs AS parent ON parent.id=dep.depends_on_job_id
                        WHERE child.principal_id=? AND child.id IN ({placeholders})
                          AND parent.principal_id=child.principal_id""",
                    (owner, *identifiers),
                ).fetchall()
                owned = {
                    row["id"] for row in db.execute(
                        f"SELECT id FROM sofia_jobs WHERE principal_id=? AND id IN ({placeholders})",
                        (owner, *identifiers),
                    ).fetchall()
                }
            result = {
                job_id: {"total": 0, "completed": 0, "failed": 0, "waiting": 0, "ready": True}
                for job_id in owned
            }
            for row in rows:
                item = result[row["job_id"]]
                item["total"] += 1
                state = row["dependency_status"]
                if state == "completed":
                    item["completed"] += 1
                elif state in ("failed", "cancelled"):
                    item["failed"] += 1
                else:
                    item["waiting"] += 1
            for item in result.values():
                item["ready"] = item["waiting"] == 0 and item["failed"] == 0
            return result
        return await asyncio.to_thread(read)

    async def active_loads(self, *, principal_id: str) -> dict[str, int]:
        """Return exact queued/running job counts by trusted execution principal."""
        owner = principal_id.strip()
        if not owner:
            raise ValueError("principal_id is required")

        def read() -> dict[str, int]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT execution_principal_id,COUNT(*) AS active_count
                       FROM sofia_jobs
                       WHERE principal_id=? AND status IN ('queued','running')
                         AND execution_principal_id IS NOT NULL
                       GROUP BY execution_principal_id""",
                    (owner,),
                ).fetchall()
            return {str(row["execution_principal_id"]): int(row["active_count"]) for row in rows}
        return await asyncio.to_thread(read)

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
