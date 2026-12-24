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
                phase TEXT NOT NULL CHECK(phase IN ('execution','rework','supervision')),
                status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled')),
                duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
                created_at REAL NOT NULL
            )""")
            schema = db.execute(
                "SELECT sql FROM sqlite_master WHERE type='table' AND name='sofia_army_agent_metrics'"
            ).fetchone()
            if schema and "'supervision'" not in (schema["sql"] or ""):
                # SQLite cannot alter a CHECK constraint; rebuild transactionally while
                # preserving existing observations from older runtime versions.
                db.execute("BEGIN IMMEDIATE")
                try:
                    db.execute("ALTER TABLE sofia_army_agent_metrics RENAME TO sofia_army_agent_metrics_legacy")
                    db.execute("""CREATE TABLE sofia_army_agent_metrics (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        owner_id TEXT NOT NULL,
                        army_id TEXT NOT NULL,
                        agent_id TEXT NOT NULL,
                        phase TEXT NOT NULL CHECK(phase IN ('execution','rework','supervision')),
                        status TEXT NOT NULL CHECK(status IN ('completed','failed','cancelled')),
                        duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
                        created_at REAL NOT NULL
                    )""")
                    db.execute(
                        """INSERT INTO sofia_army_agent_metrics
                           (id,owner_id,army_id,agent_id,phase,status,duration_ms,created_at)
                           SELECT id,owner_id,army_id,agent_id,phase,status,duration_ms,created_at
                           FROM sofia_army_agent_metrics_legacy"""
                    )
                    db.execute("DROP TABLE sofia_army_agent_metrics_legacy")
                    db.commit()
                except Exception:
                    db.rollback()
                    raise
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
        if phase not in {"execution", "rework", "supervision"}:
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
                       SUM(CASE WHEN phase IN ('execution','rework') THEN 1 ELSE 0 END) AS attempts,
                       SUM(CASE WHEN phase IN ('execution','rework') AND status='completed' THEN 1 ELSE 0 END) AS completed,
                       SUM(CASE WHEN phase IN ('execution','rework') AND status='failed' THEN 1 ELSE 0 END) AS failed,
                       SUM(CASE WHEN phase IN ('execution','rework') AND status='cancelled' THEN 1 ELSE 0 END) AS cancelled,
                       SUM(CASE WHEN phase='rework' THEN 1 ELSE 0 END) AS rework_attempts,
                       SUM(CASE WHEN phase='supervision' THEN 1 ELSE 0 END) AS supervision_attempts,
                       CAST(AVG(CASE WHEN phase IN ('execution','rework') THEN duration_ms END) AS INTEGER) AS average_duration_ms,
                       MAX(CASE WHEN phase IN ('execution','rework') THEN created_at END) AS last_execution_at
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
                    "supervision_attempts": int(row["supervision_attempts"] or 0),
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



def build_capability_matches(
    agents: list[dict[str, Any]],
    task_type: str,
    metrics: list[dict[str, Any]] | None = None,
    *,
    min_attempts: int = 3,
) -> dict[str, Any]:
    """Match declared capabilities exactly; observed outcomes are a secondary tie-breaker."""
    if not isinstance(task_type, str) or not task_type.strip() or len(task_type) > 100:
        raise ValueError("task_type must be a non-empty string of at most 100 characters")
    if not 1 <= min_attempts <= 100:
        raise ValueError("min_attempts must be between 1 and 100")

    requested = " ".join(task_type.casefold().split())
    metric_by_id = {
        item.get("agent_id"): item for item in (metrics or [])
        if isinstance(item, dict) and isinstance(item.get("agent_id"), str)
    }
    matches: list[dict[str, Any]] = []
    without_capability: list[str] = []
    for position, agent in enumerate(agents):
        if not isinstance(agent, dict) or not isinstance(agent.get("id"), str):
            continue
        labels = agent.get("capability_labels", [])
        if not isinstance(labels, list):
            labels = []
        declared = [
            label.strip() for label in labels
            if isinstance(label, str) and label.strip()
        ]
        matched = [label for label in declared if " ".join(label.casefold().split()) == requested]
        if not matched:
            if not declared:
                without_capability.append(agent["id"])
            continue
        observed = metric_by_id.get(agent["id"], {})
        attempts = observed.get("attempts", 0)
        if not isinstance(attempts, int) or attempts < 0:
            attempts = 0
        has_evidence = attempts >= min_attempts
        matches.append({
            "agent_id": agent["id"],
            "name": agent.get("name", ""),
            "role": agent.get("role", ""),
            "matched_capabilities": matched,
            "observed_attempts": attempts,
            "performance_tiebreaker": ({
                "completion_rate": float(observed.get("completion_rate", 0.0)),
                "average_duration_ms": int(observed.get("average_duration_ms", 0)),
            } if has_evidence else None),
            "_position": position,
        })
    matches.sort(key=lambda item: (
        -(item["performance_tiebreaker"]["completion_rate"]
          if item["performance_tiebreaker"] is not None else -1.0),
        item["performance_tiebreaker"]["average_duration_ms"]
        if item["performance_tiebreaker"] is not None else 2**63 - 1,
        item["_position"],
    ))
    for rank, item in enumerate(matches, start=1):
        item["rank"] = rank
        item.pop("_position")
    return {
        "task_type": task_type.strip(),
        "matches": matches,
        "agents_without_declared_capabilities": without_capability,
        "no_match": not matches,
        "minimum_attempts_for_performance": min_attempts,
        "matching_policy": "exact_declared_capability",
        "performance_is_secondary": True,
        "advisory_only": True,
        "execution_order_changed": False,
        "permissions_or_approvals_bypassed": False,
    }
