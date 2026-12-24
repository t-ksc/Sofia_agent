"""Resource accounting primitives and a conservative worker-pool planner.

Resource quantities use integer units: millicores, MiB, GPU count, and GPU MiB.
This module is deliberately independent of process spawning; deployment adapters
must implement scaling after reviewing a WorkerPoolPlan.
"""
from __future__ import annotations

import json
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable


_RESOURCE_KEYS = ("cpu_millicores", "memory_mib", "gpu_count", "gpu_memory_mib")


@dataclass(frozen=True)
class ResourceVector:
    cpu_millicores: int = 0
    memory_mib: int = 0
    gpu_count: int = 0
    gpu_memory_mib: int = 0

    def __post_init__(self) -> None:
        for key in _RESOURCE_KEYS:
            value = getattr(self, key)
            if not isinstance(value, int) or isinstance(value, bool) or value < 0:
                raise ValueError(f"{key} must be a non-negative integer")

    @classmethod
    def from_mapping(cls, value: dict[str, int] | None) -> "ResourceVector":
        if value is None:
            return cls()
        if not isinstance(value, dict) or set(value) - set(_RESOURCE_KEYS):
            raise ValueError("resource vector contains unsupported fields")
        return cls(**value)

    def fits(self, capacity: "ResourceVector") -> bool:
        return all(getattr(self, key) <= getattr(capacity, key) for key in _RESOURCE_KEYS)

    def __add__(self, other: "ResourceVector") -> "ResourceVector":
        return ResourceVector(**{
            key: getattr(self, key) + getattr(other, key) for key in _RESOURCE_KEYS
        })

    def remaining_after(self, used: "ResourceVector") -> "ResourceVector":
        if not used.fits(self):
            raise ValueError("used resources exceed capacity")
        return ResourceVector(**{
            key: getattr(self, key) - getattr(used, key) for key in _RESOURCE_KEYS
        })

    def as_dict(self) -> dict[str, int]:
        return {key: getattr(self, key) for key in _RESOURCE_KEYS}


class SQLiteResourceLedger:
    """Durable reservations; uncertain executions retain capacity until reconciled."""

    def __init__(
        self, database: str, *,
        approval_verifier: Callable[[str, str], bool] | None = None,
    ) -> None:
        self.database = database
        self.approval_verifier = approval_verifier
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_resource_reservations (
                    job_id TEXT PRIMARY KEY,
                    worker_id TEXT NOT NULL,
                    resources_json TEXT NOT NULL,
                    state TEXT NOT NULL CHECK(state IN ('active','uncertain')),
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL
                )
            """)
            db.execute("""
                CREATE INDEX IF NOT EXISTS sofia_resource_reservations_worker
                ON sofia_resource_reservations(worker_id,state)
            """)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA busy_timeout=15000")
        return db

    def reserve(
        self, *, job_id: str, worker_id: str, request: ResourceVector,
        capacity: ResourceVector,
    ) -> bool:
        if not job_id.strip() or not worker_id.strip():
            raise ValueError("job_id and worker_id are required")
        if not request.fits(capacity):
            return False
        now = time.time()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute(
                "SELECT worker_id,resources_json FROM sofia_resource_reservations WHERE job_id=?",
                (job_id,),
            ).fetchone()
            if existing is not None:
                db.rollback()
                return False
            rows = db.execute(
                "SELECT resources_json FROM sofia_resource_reservations WHERE worker_id=?",
                (worker_id,),
            ).fetchall()
            used = ResourceVector()
            for row in rows:
                used = used + ResourceVector.from_mapping(json.loads(row["resources_json"]))
            combined = used + request
            if not combined.fits(capacity):
                db.rollback()
                return False
            db.execute(
                """INSERT INTO sofia_resource_reservations
                   (job_id,worker_id,resources_json,state,created_at,updated_at)
                   VALUES(?,?,?,'active',?,?)""",
                (job_id, worker_id, json.dumps(request.as_dict(), sort_keys=True), now, now),
            )
            db.commit()
            return True

    def release(self, *, job_id: str, worker_id: str) -> bool:
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            cursor = db.execute(
                "DELETE FROM sofia_resource_reservations WHERE job_id=? AND worker_id=? AND state='active'",
                (job_id, worker_id),
            )
            db.commit()
            return cursor.rowcount == 1

    def mark_uncertain(self, *, job_id: str, worker_id: str) -> bool:
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            cursor = db.execute(
                """UPDATE sofia_resource_reservations SET state='uncertain',updated_at=?
                   WHERE job_id=? AND worker_id=? AND state='active'""",
                (time.time(), job_id, worker_id),
            )
            db.commit()
            return cursor.rowcount == 1

    def reconcile_release(
        self, *, job_id: str, approved_by: str, note: str,
    ) -> bool:
        approver = approved_by.strip()
        if not approver or self.approval_verifier is None:
            raise ValueError("a trusted owner approval verifier and approver identity are required")
        if not self.approval_verifier(job_id, approver):
            raise ValueError("owner approval was not verified")
        if len(note.strip()) < 12:
            raise ValueError("a reconciliation note of at least 12 characters is required")
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            cursor = db.execute(
                "DELETE FROM sofia_resource_reservations WHERE job_id=? AND state='uncertain'",
                (job_id,),
            )
            db.commit()
            return cursor.rowcount == 1

    def usage(self, *, worker_id: str) -> ResourceVector:
        with self._connect() as db:
            rows = db.execute(
                "SELECT resources_json FROM sofia_resource_reservations WHERE worker_id=?",
                (worker_id,),
            ).fetchall()
        used = ResourceVector()
        for row in rows:
            used = used + ResourceVector.from_mapping(json.loads(row["resources_json"]))
        return used


@dataclass(frozen=True)
class WorkerPoolSpec:
    pool_id: str
    capacity: ResourceVector
    min_workers: int = 0
    max_workers: int = 10
    labels: frozenset[str] = frozenset()

    def __post_init__(self) -> None:
        if not self.pool_id.strip():
            raise ValueError("pool_id is required")
        if self.min_workers < 0 or self.max_workers < self.min_workers:
            raise ValueError("worker bounds must satisfy 0 <= min_workers <= max_workers")


@dataclass(frozen=True)
class WorkerPoolPlan:
    pool_id: str
    current_workers: int
    desired_workers: int
    queued_jobs_fit: int
    queued_jobs_unplaced: int


class WorkerPoolPlanner:
    """Greedy, deterministic planning only; never spawns or terminates processes."""

    @staticmethod
    def plan(
        *, pools: Iterable[WorkerPoolSpec], queued_jobs: Iterable[dict],
        current_workers: dict[str, int],
    ) -> tuple[WorkerPoolPlan, ...]:
        plans: list[WorkerPoolPlan] = []
        remaining_jobs = list(queued_jobs)
        for pool in pools:
            current = current_workers.get(pool.pool_id, 0)
            if not isinstance(current, int) or isinstance(current, bool) or current < 0:
                raise ValueError("current worker counts must be non-negative integers")
            bins = [pool.capacity for _ in range(current)]
            placed_indexes: set[int] = set()
            eligible_count = 0
            for job_index, job in enumerate(remaining_jobs):
                labels = frozenset(job.get("required_labels", ()))
                if not labels.issubset(pool.labels):
                    continue
                request = ResourceVector.from_mapping(job.get("resources"))
                if not request.fits(pool.capacity):
                    continue
                eligible_count += 1
                for index, available in enumerate(bins):
                    if request.fits(available):
                        bins[index] = available.remaining_after(request)
                        placed_indexes.add(job_index)
                        break
                else:
                    if len(bins) < pool.max_workers:
                        bins.append(pool.capacity.remaining_after(request))
                        placed_indexes.add(job_index)
            desired = min(pool.max_workers, max(pool.min_workers, len(bins)))
            plans.append(WorkerPoolPlan(
                pool_id=pool.pool_id, current_workers=current,
                desired_workers=desired, queued_jobs_fit=len(placed_indexes),
                queued_jobs_unplaced=max(0, eligible_count - len(placed_indexes)),
            ))
            remaining_jobs = [
                job for index, job in enumerate(remaining_jobs)
                if index not in placed_indexes
            ]
        return tuple(plans)
