"""Owner-scoped, privacy-minimizing performance metrics for Agent Armies."""
from __future__ import annotations

import asyncio
import sqlite3
import time
from pathlib import Path
from typing import Any


class SQLiteArmyMetricsStore:
    """Persist bounded execution facts; never stores prompts, outputs, or tool data."""

    def __init__(self, database: str, *, max_records_per_owner: int = 5000) -> None:
        if not 100 <= max_records_per_owner <= 100_000:
            raise ValueError("max_records_per_owner must be between 100 and 100000")
        self.database = database
        self.max_records_per_owner = max_records_per_owner
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS sofia_army_agent_metrics (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                owner_id TEXT NOT NULL,
                army_id TEXT NOT NULL,
                agent_id TEXT NOT NULL,
                phase TEXT NOT NULL CHECK(phase IN ('execution','rework')),
                status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled')),
                duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
                created_at REAL NOT NULL
            )""")
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_army_metrics_owner_army "
                "ON sofia_army_agent_metrics(owner_id, army_id, agent_id, created_at)"
            )

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    async def record(
        self, *, owner_id: str, army_id: str, agent_id: str,
        phase: str, status: str, duration_ms: int,
    ) -> None:
        if not owner_id.strip() or not army_id.strip() or not agent_id.strip():
            raise ValueError("owner_id, army_id, and agent_id are required")
        if phase not in {"execution", "rework"}:
            raise ValueError("unsupported metric phase")
        if status not in {"completed", "failed", "cancelled"}:
            raise ValueError("unsupported metric status")
        if not isinstance(duration_ms, int) or duration_ms < 0:
            raise ValueError("duration_ms must be a non-negative integer")
        now = time.time()

        def write() -> None:
            with self._connect() as db:
                db.execute(
                    """INSERT INTO sofia_army_agent_metrics
                       (owner_id,army_id,agent_id,phase,status,duration_ms,created_at)
                       VALUES(?,?,?,?,?,?,?)""",
                    (owner_id, army_id, agent_id, phase, status, min(duration_ms, 86_400_000), now),
                )
                db.execute(
                    """DELETE FROM sofia_army_agent_metrics
                       WHERE owner_id=? AND id NOT IN (
                         SELECT id FROM sofia_army_agent_metrics
                         WHERE owner_id=? ORDER BY id DESC LIMIT ?
                       )""",
                    (owner_id, owner_id, self.max_records_per_owner),
                )
        await asyncio.to_thread(write)

    async def summary(self, *, owner_id: str, army_id: str) -> list[dict[str, Any]]:
        if not owner_id.strip() or not army_id.strip():
            raise ValueError("owner_id and army_id are required")

        def read() -> list[dict[str, Any]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT agent_id,
                       COUNT(*) AS attempts,
                       SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
                       SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
                       SUM(CASE WHEN status='cancelled' THEN 1 ELSE 0 END) AS cancelled,
                       SUM(CASE WHEN phase='rework' THEN 1 ELSE 0 END) AS rework_attempts,
                       CAST(AVG(duration_ms) AS INTEGER) AS average_duration_ms,
                       MAX(created_at) AS last_execution_at
                       FROM sofia_army_agent_metrics
                       WHERE owner_id=? AND army_id=?
                       GROUP BY agent_id ORDER BY agent_id""",
                    (owner_id, army_id),
                ).fetchall()
            result = []
            for row in rows:
                attempts = int(row["attempts"])
                completed = int(row["completed"] or 0)
                result.append({
                    "agent_id": row["agent_id"],
                    "attempts": attempts,
                    "completed": completed,
                    "failed": int(row["failed"] or 0),
                    "cancelled": int(row["cancelled"] or 0),
                    "rework_attempts": int(row["rework_attempts"] or 0),
                    "completion_rate": round(completed / attempts, 4) if attempts else 0.0,
                    "average_duration_ms": int(row["average_duration_ms"] or 0),
                    "last_execution_at": row["last_execution_at"],
                    "evidence": "observed execution outcomes; not a measure of semantic accuracy",
                })
            return result
        return await asyncio.to_thread(read)


def build_agent_recommendations(
    metrics: list[dict[str, Any]],
    allowed_agent_ids: list[str],
    *,
    min_attempts: int = 3,
) -> dict[str, Any]:
    """Rank only explicitly allowed agents with enough observed executions.

    This is advisory metadata only. It never mutates army definitions or execution order.
    """
    if not 1 <= min_attempts <= 100:
        raise ValueError("min_attempts must be between 1 and 100")
    allowed = list(dict.fromkeys(
        agent_id for agent_id in allowed_agent_ids
        if isinstance(agent_id, str) and agent_id
    ))
    by_id = {
        item.get("agent_id"): item for item in metrics
        if isinstance(item, dict) and item.get("agent_id") in allowed
    }
    ranked: list[dict[str, Any]] = []
    insufficient: list[dict[str, Any]] = []
    for position, agent_id in enumerate(allowed):
        item = by_id.get(agent_id)
        attempts = int(item.get("attempts", 0)) if item else 0
        if item is None or attempts < min_attempts:
            insufficient.append({
                "agent_id": agent_id,
                "attempts": attempts,
                "minimum_attempts": min_attempts,
                "reason": "insufficient_observations",
                "_position": position,
            })
            continue
        ranked.append({
            "agent_id": agent_id,
            "attempts": attempts,
            "completion_rate": float(item.get("completion_rate", 0.0)),
            "average_duration_ms": int(item.get("average_duration_ms", 0)),
            "basis": "observed completion rate, then average duration; not semantic accuracy",
            "_position": position,
        })
    ranked.sort(key=lambda item: (
        -item["completion_rate"], item["average_duration_ms"],
        -item["attempts"], item["_position"],
    ))
    for rank, item in enumerate(ranked, start=1):
        item["rank"] = rank
        item.pop("_position")
    for item in insufficient:
        item.pop("_position")
    return {
        "ranked": ranked,
        "insufficient_data": insufficient,
        "minimum_attempts": min_attempts,
        "advisory_only": True,
        "execution_order_changed": False,
    }
