"""Durable worker-pool registry and worker lifecycle tracking.

This module records desired pool configuration and worker liveness. It does not
spawn, terminate, or resize processes; deployment adapters consume its state.
"""
from __future__ import annotations

import json
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .resource_pool import ResourceVector, WorkerPoolSpec


_WORKER_STATES = frozenset({"starting", "active", "draining", "stopped", "unhealthy"})


@dataclass(frozen=True)
class WorkerRecord:
    worker_id: str
    pool_id: str
    state: str
    capacity: ResourceVector
    labels: tuple[str, ...]
    started_at: float | None
    last_heartbeat_at: float | None
    updated_at: float


class SQLiteWorkerPoolManager:
    """Persistent pool desired state and worker lifecycle registry."""

    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS sofia_worker_pools (
                    pool_id TEXT PRIMARY KEY,
                    capacity_json TEXT NOT NULL,
                    min_workers INTEGER NOT NULL CHECK(min_workers >= 0),
                    max_workers INTEGER NOT NULL CHECK(max_workers >= min_workers),
                    labels_json TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
                    updated_at REAL NOT NULL
                );
                CREATE TABLE IF NOT EXISTS sofia_workers (
                    worker_id TEXT PRIMARY KEY,
                    pool_id TEXT NOT NULL REFERENCES sofia_worker_pools(pool_id),
                    state TEXT NOT NULL CHECK(state IN
                      ('starting','active','draining','stopped','unhealthy')),
                    capacity_json TEXT NOT NULL,
                    labels_json TEXT NOT NULL,
                    started_at REAL,
                    last_heartbeat_at REAL,
                    updated_at REAL NOT NULL
                );
                CREATE INDEX IF NOT EXISTS sofia_workers_pool_state
                    ON sofia_workers(pool_id,state);
                CREATE INDEX IF NOT EXISTS sofia_workers_heartbeat
                    ON sofia_workers(state,last_heartbeat_at);
            """)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA busy_timeout=15000")
        db.execute("PRAGMA foreign_keys=ON")
        return db

    @staticmethod
    def _labels(labels: Any) -> tuple[str, ...]:
        if not isinstance(labels, (tuple, list, set, frozenset)):
            raise ValueError("labels must be a collection of strings")
        values = tuple(labels)
        if len(values) > 32 or any(
            not isinstance(item, str) or not item.strip() or len(item) > 64
            for item in values
        ):
            raise ValueError("labels must contain up to 32 non-empty strings of at most 64 chars")
        return tuple(sorted(set(values)))

    def upsert_pool(self, spec: WorkerPoolSpec, *, enabled: bool = True) -> None:
        if not isinstance(spec, WorkerPoolSpec):
            raise ValueError("spec must be a WorkerPoolSpec")
        if not isinstance(enabled, bool):
            raise ValueError("enabled must be a boolean")
        now = time.time()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute(
                """INSERT INTO sofia_worker_pools
                   (pool_id,capacity_json,min_workers,max_workers,labels_json,enabled,updated_at)
                   VALUES(?,?,?,?,?,?,?)
                   ON CONFLICT(pool_id) DO UPDATE SET
                     capacity_json=excluded.capacity_json,
                     min_workers=excluded.min_workers,max_workers=excluded.max_workers,
                     labels_json=excluded.labels_json,enabled=excluded.enabled,
                     updated_at=excluded.updated_at""",
                (spec.pool_id, json.dumps(spec.capacity.as_dict(), sort_keys=True),
                 spec.min_workers, spec.max_workers,
                 json.dumps(sorted(spec.labels)), int(enabled), now),
            )
            db.commit()

    def register_worker(
        self, *, worker_id: str, pool_id: str, capacity: ResourceVector,
        labels: tuple[str, ...] | list[str] = (), state: str = "starting",
    ) -> WorkerRecord:
        worker_id = worker_id.strip() if isinstance(worker_id, str) else ""
        pool_id = pool_id.strip() if isinstance(pool_id, str) else ""
        if not worker_id or not pool_id:
            raise ValueError("worker_id and pool_id are required")
        if not isinstance(capacity, ResourceVector):
            raise ValueError("capacity must be a ResourceVector")
        if state not in {"starting", "active"}:
            raise ValueError("new workers must start in starting or active state")
        normalized_labels = self._labels(labels)
        now = time.time()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            pool = db.execute(
                "SELECT enabled,capacity_json,labels_json FROM sofia_worker_pools WHERE pool_id=?",
                (pool_id,),
            ).fetchone()
            if pool is None or not pool["enabled"]:
                db.rollback()
                raise ValueError("worker pool is missing or disabled")
            pool_capacity = ResourceVector.from_mapping(json.loads(pool["capacity_json"]))
            if not capacity.fits(pool_capacity):
                db.rollback()
                raise ValueError("worker capacity exceeds the pool capacity")
            pool_labels = set(json.loads(pool["labels_json"]))
            if not set(normalized_labels).issubset(pool_labels):
                db.rollback()
                raise ValueError("worker labels must be a subset of pool labels")
            existing = db.execute(
                "SELECT state FROM sofia_workers WHERE worker_id=?", (worker_id,),
            ).fetchone()
            if existing and existing["state"] not in {"stopped", "unhealthy"}:
                db.rollback()
                raise ValueError("worker_id is already registered and not stopped")
            db.execute(
                """INSERT INTO sofia_workers
                   (worker_id,pool_id,state,capacity_json,labels_json,started_at,
                    last_heartbeat_at,updated_at)
                   VALUES(?,?,?,?,?,?,?,?)
                   ON CONFLICT(worker_id) DO UPDATE SET
                     pool_id=excluded.pool_id,state=excluded.state,
                     capacity_json=excluded.capacity_json,labels_json=excluded.labels_json,
                     started_at=excluded.started_at,last_heartbeat_at=excluded.last_heartbeat_at,
                     updated_at=excluded.updated_at""",
                (worker_id,pool_id,state,json.dumps(capacity.as_dict(),sort_keys=True),
                 json.dumps(normalized_labels),now if state == "active" else None,
                 now if state == "active" else None,now),
            )
            db.commit()
        return self.get_worker(worker_id)

    def heartbeat(self, *, worker_id: str) -> bool:
        now = time.time()
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            cursor = db.execute(
                """UPDATE sofia_workers SET state='active',last_heartbeat_at=?,updated_at=?,
                   started_at=COALESCE(started_at,?)
                   WHERE worker_id=? AND state IN ('starting','active')""",
                (now,now,now,worker_id),
            )
            db.commit()
            return cursor.rowcount == 1

    def transition(self, *, worker_id: str, state: str) -> bool:
        if state not in {"draining", "stopped", "unhealthy"}:
            raise ValueError("only draining, stopped, or unhealthy are explicit transitions")
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            cursor = db.execute(
                """UPDATE sofia_workers SET state=?,updated_at=?
                   WHERE worker_id=? AND state IN ('starting','active','draining','unhealthy')""",
                (state,time.time(),worker_id),
            )
            db.commit()
            return cursor.rowcount == 1

    def mark_stale(self, *, heartbeat_timeout_seconds: float) -> tuple[str, ...]:
        if heartbeat_timeout_seconds <= 0:
            raise ValueError("heartbeat_timeout_seconds must be positive")
        cutoff = time.time() - heartbeat_timeout_seconds
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute(
                """SELECT worker_id FROM sofia_workers
                   WHERE state IN ('starting','active') AND
                     (last_heartbeat_at IS NULL OR last_heartbeat_at<=?)""",
                (cutoff,),
            ).fetchall()
            ids = tuple(row["worker_id"] for row in rows)
            if ids:
                placeholders = ",".join("?" for _ in ids)
                db.execute(
                    f"UPDATE sofia_workers SET state='unhealthy',updated_at=? WHERE worker_id IN ({placeholders})",
                    (time.time(),*ids),
                )
            db.commit()
            return ids

    def get_worker(self, worker_id: str) -> WorkerRecord:
        with self._connect() as db:
            row = db.execute("SELECT * FROM sofia_workers WHERE worker_id=?", (worker_id,)).fetchone()
        if row is None:
            raise KeyError(worker_id)
        return WorkerRecord(
            worker_id=row["worker_id"],pool_id=row["pool_id"],state=row["state"],
            capacity=ResourceVector.from_mapping(json.loads(row["capacity_json"])),
            labels=tuple(json.loads(row["labels_json"])),started_at=row["started_at"],
            last_heartbeat_at=row["last_heartbeat_at"],updated_at=row["updated_at"],
        )

    def list_workers(self, *, pool_id: str | None = None) -> tuple[WorkerRecord, ...]:
        with self._connect() as db:
            if pool_id is None:
                rows = db.execute("SELECT worker_id FROM sofia_workers ORDER BY pool_id,worker_id").fetchall()
            else:
                rows = db.execute(
                    "SELECT worker_id FROM sofia_workers WHERE pool_id=? ORDER BY worker_id",
                    (pool_id,),
                ).fetchall()
        return tuple(self.get_worker(row["worker_id"]) for row in rows)

    def pool_status(self, *, pool_id: str) -> dict[str, Any]:
        with self._connect() as db:
            pool = db.execute("SELECT * FROM sofia_worker_pools WHERE pool_id=?", (pool_id,)).fetchone()
            if pool is None:
                raise KeyError(pool_id)
            rows = db.execute(
                "SELECT state,COUNT(*) AS amount FROM sofia_workers WHERE pool_id=? GROUP BY state",
                (pool_id,),
            ).fetchall()
        counts = {state: 0 for state in _WORKER_STATES}
        counts.update({row["state"]: int(row["amount"]) for row in rows})
        return {
            "pool_id":pool_id,"enabled":bool(pool["enabled"]),
            "min_workers":int(pool["min_workers"]),"max_workers":int(pool["max_workers"]),
            "desired_workers":max(int(pool["min_workers"]),0) if pool["enabled"] else 0,
            "workers":counts,"registered_workers":sum(counts.values()),
        }
