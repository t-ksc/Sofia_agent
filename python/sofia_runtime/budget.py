"""Owner-scoped atomic request/token budget reservations.

Provider-boundary admission control with owner-scoped recovery inspection.
It deliberately does not estimate currency cost or infer model prices.
"""
from __future__ import annotations

import asyncio
import sqlite3
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any


class BudgetExceededError(RuntimeError):
    """The owner's configured request or token budget has no remaining capacity."""


@dataclass(frozen=True, slots=True)
class BudgetPolicy:
    owner_id: str
    window_seconds: int
    max_requests: int | None = None
    max_tokens: int | None = None


class SQLiteBudgetLedger:
    """SQLite-backed reservation ledger safe across concurrent worker processes."""

    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_budget_policies (
                    owner_id TEXT PRIMARY KEY,
                    window_seconds INTEGER NOT NULL CHECK(window_seconds > 0),
                    max_requests INTEGER CHECK(max_requests IS NULL OR max_requests >= 0),
                    max_tokens INTEGER CHECK(max_tokens IS NULL OR max_tokens >= 0),
                    updated_at REAL NOT NULL
                )
            """)
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_budget_reservations (
                    owner_id TEXT NOT NULL,
                    reservation_id TEXT NOT NULL,
                    window_start INTEGER NOT NULL,
                    request_units INTEGER NOT NULL CHECK(request_units > 0),
                    reserved_tokens INTEGER NOT NULL CHECK(reserved_tokens >= 0),
                    actual_tokens INTEGER,
                    state TEXT NOT NULL CHECK(state IN ('reserved','settled','released')),
                    run_id TEXT,
                    agent_id TEXT,
                    provider TEXT,
                    model TEXT,
                    settlement_source TEXT,
                    settlement_reference TEXT,
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY(owner_id, reservation_id)
                )
            """)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(sofia_budget_reservations)").fetchall()}
            for name, declaration in (
                ("run_id", "TEXT"), ("agent_id", "TEXT"), ("provider", "TEXT"),
                ("model", "TEXT"), ("settlement_source", "TEXT"),
                ("settlement_reference", "TEXT"),
            ):
                if name not in columns:
                    db.execute(f"ALTER TABLE sofia_budget_reservations ADD COLUMN {name} {declaration}")
            db.execute("""
                CREATE INDEX IF NOT EXISTS sofia_budget_active
                ON sofia_budget_reservations(owner_id, state, created_at)
            """)
            db.execute("""
                CREATE INDEX IF NOT EXISTS sofia_budget_window
                ON sofia_budget_reservations(owner_id, window_start, state)
            """)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=30, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=30000")
        return db

    @staticmethod
    def _validate_owner(owner_id: str) -> None:
        if not isinstance(owner_id, str) or not owner_id.strip():
            raise ValueError("owner_id is required")

    async def ensure_default_policy(self, owner_id: str, *, window_seconds: int = 86400) -> None:
        """Install an unlimited compatibility policy only when no owner policy exists."""
        self._validate_owner(owner_id)
        if isinstance(window_seconds, bool) or not isinstance(window_seconds, int) or window_seconds < 1:
            raise ValueError("window_seconds must be a positive integer")

        def write() -> None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("""
                    INSERT OR IGNORE INTO sofia_budget_policies
                    (owner_id,window_seconds,max_requests,max_tokens,updated_at)
                    VALUES(?,?,NULL,NULL,?)
                """, (owner_id, window_seconds, time.time()))
                db.execute("COMMIT")
        await asyncio.to_thread(write)

    async def configure(self, policy: BudgetPolicy) -> dict[str, Any]:
        self._validate_owner(policy.owner_id)
        if isinstance(policy.window_seconds, bool) or not isinstance(policy.window_seconds, int) or policy.window_seconds < 1:
            raise ValueError("window_seconds must be a positive integer")
        for name, value in (("max_requests", policy.max_requests), ("max_tokens", policy.max_tokens)):
            if value is not None and (isinstance(value, bool) or not isinstance(value, int) or value < 0):
                raise ValueError(f"{name} must be a non-negative integer or None")

        def write() -> dict[str, Any]:
            now = time.time()
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                db.execute("""
                    INSERT INTO sofia_budget_policies(owner_id,window_seconds,max_requests,max_tokens,updated_at)
                    VALUES(?,?,?,?,?)
                    ON CONFLICT(owner_id) DO UPDATE SET
                      window_seconds=excluded.window_seconds,
                      max_requests=excluded.max_requests,
                      max_tokens=excluded.max_tokens,
                      updated_at=excluded.updated_at
                """, (policy.owner_id, policy.window_seconds, policy.max_requests, policy.max_tokens, now))
                db.execute("COMMIT")
            return {"owner_id": policy.owner_id, "window_seconds": policy.window_seconds,
                    "max_requests": policy.max_requests, "max_tokens": policy.max_tokens}
        return await asyncio.to_thread(write)

    async def reserve(
        self, *, owner_id: str, reservation_id: str,
        request_units: int = 1, reserved_tokens: int = 0,
        run_id: str | None = None, agent_id: str | None = None,
        provider: str | None = None, model: str | None = None,
        now: float | None = None,
    ) -> dict[str, Any]:
        self._validate_owner(owner_id)
        if not isinstance(reservation_id, str) or not reservation_id.strip():
            raise ValueError("reservation_id is required")
        if isinstance(request_units, bool) or not isinstance(request_units, int) or request_units < 1:
            raise ValueError("request_units must be a positive integer")
        if isinstance(reserved_tokens, bool) or not isinstance(reserved_tokens, int) or reserved_tokens < 0:
            raise ValueError("reserved_tokens must be a non-negative integer")

        def write() -> dict[str, Any]:
            timestamp = time.time() if now is None else float(now)
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                existing = db.execute(
                    "SELECT * FROM sofia_budget_reservations WHERE owner_id=? AND reservation_id=?",
                    (owner_id, reservation_id),
                ).fetchone()
                if existing is not None:
                    if (existing["request_units"], existing["reserved_tokens"]) != (request_units, reserved_tokens):
                        db.execute("ROLLBACK")
                        raise ValueError("reservation_id already exists with different reservation amounts")
                    if existing["state"] != "reserved":
                        db.execute("ROLLBACK")
                        raise ValueError("reservation_id is already terminal and cannot authorize another provider dispatch")
                    db.execute("COMMIT")
                    return dict(existing)

                policy = db.execute(
                    "SELECT * FROM sofia_budget_policies WHERE owner_id=?", (owner_id,)
                ).fetchone()
                if policy is None:
                    db.execute("COMMIT")
                    raise BudgetExceededError("No budget policy is configured for this owner")
                window_start = int(timestamp // policy["window_seconds"]) * policy["window_seconds"]
                usage = db.execute("""
                    SELECT COALESCE(SUM(request_units),0) AS requests,
                           COALESCE(SUM(CASE WHEN state='reserved' THEN reserved_tokens
                                             WHEN state='settled' THEN actual_tokens ELSE 0 END),0) AS tokens
                    FROM sofia_budget_reservations
                    WHERE owner_id=? AND window_start=? AND state IN ('reserved','settled')
                """, (owner_id, window_start)).fetchone()
                if policy["max_requests"] is not None and usage["requests"] + request_units > policy["max_requests"]:
                    db.execute("ROLLBACK")
                    raise BudgetExceededError("Request budget exceeded")
                if policy["max_tokens"] is not None and usage["tokens"] + reserved_tokens > policy["max_tokens"]:
                    db.execute("ROLLBACK")
                    raise BudgetExceededError("Token budget exceeded")
                db.execute("""
                    INSERT INTO sofia_budget_reservations
                    (owner_id,reservation_id,window_start,request_units,reserved_tokens,
                     actual_tokens,state,run_id,agent_id,provider,model,created_at,updated_at)
                    VALUES(?,?,?,?,?,NULL,'reserved',?,?,?,?,?,?)
                """, (owner_id, reservation_id, window_start, request_units, reserved_tokens,
                      run_id, agent_id, provider, model, timestamp, timestamp))
                row = db.execute(
                    "SELECT * FROM sofia_budget_reservations WHERE owner_id=? AND reservation_id=?",
                    (owner_id, reservation_id),
                ).fetchone()
                db.execute("COMMIT")
                return dict(row)
        return await asyncio.to_thread(write)

    async def settle(
        self, *, owner_id: str, reservation_id: str, actual_tokens: int,
        now: float | None = None, settlement_source: str = "provider_response",
        settlement_reference: str | None = None,
    ) -> dict[str, Any]:
        self._validate_owner(owner_id)
        if not isinstance(settlement_source, str) or not settlement_source.strip():
            raise ValueError("settlement_source is required")
        if settlement_reference is not None and (not isinstance(settlement_reference, str) or not settlement_reference.strip()):
            raise ValueError("settlement_reference must be a non-empty string")
        if isinstance(actual_tokens, bool) or not isinstance(actual_tokens, int) or actual_tokens < 0:
            raise ValueError("actual_tokens must be a non-negative integer")

        def write() -> dict[str, Any]:
            timestamp = time.time() if now is None else float(now)
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT * FROM sofia_budget_reservations WHERE owner_id=? AND reservation_id=?",
                    (owner_id, reservation_id),
                ).fetchone()
                if row is None:
                    db.execute("ROLLBACK")
                    raise KeyError("Budget reservation not found")
                if row["state"] == "settled":
                    if row["actual_tokens"] != actual_tokens:
                        db.execute("ROLLBACK")
                        raise ValueError("Reservation was already settled with different usage")
                    db.execute("COMMIT")
                    return dict(row)
                if row["state"] != "reserved":
                    db.execute("ROLLBACK")
                    raise ValueError("Only active reservations can be settled")
                # A provider has already consumed these tokens. Always record actual
                # usage even if it exceeds the reservation or policy; hiding it would
                # understate spend. The next snapshot exposes the over-limit state.
                db.execute("""
                    UPDATE sofia_budget_reservations
                    SET actual_tokens=?,state='settled',updated_at=?,
                        settlement_source=?,settlement_reference=?
                    WHERE owner_id=? AND reservation_id=?
                """, (actual_tokens, timestamp, settlement_source, settlement_reference,
                      owner_id, reservation_id))
                settled = db.execute(
                    "SELECT * FROM sofia_budget_reservations WHERE owner_id=? AND reservation_id=?",
                    (owner_id, reservation_id),
                ).fetchone()
                db.execute("COMMIT")
                return dict(settled)
        return await asyncio.to_thread(write)

    async def release(self, *, owner_id: str, reservation_id: str) -> bool:
        self._validate_owner(owner_id)

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    "SELECT state FROM sofia_budget_reservations WHERE owner_id=? AND reservation_id=?",
                    (owner_id, reservation_id),
                ).fetchone()
                if row is None or row["state"] == "released":
                    db.execute("COMMIT")
                    return False
                if row["state"] != "reserved":
                    db.execute("ROLLBACK")
                    raise ValueError("Only active reservations can be released")
                db.execute("""
                    UPDATE sofia_budget_reservations SET state='released',updated_at=?
                    WHERE owner_id=? AND reservation_id=?
                """, (time.time(), owner_id, reservation_id))
                db.execute("COMMIT")
                return True
        return await asyncio.to_thread(write)

    async def list_active(
        self, *, owner_id: str, older_than_seconds: int = 0,
        limit: int = 100, now: float | None = None,
    ) -> list[dict[str, Any]]:
        """List this owner's unresolved reservations; never expires them automatically."""
        self._validate_owner(owner_id)
        if isinstance(older_than_seconds, bool) or not isinstance(older_than_seconds, int) or older_than_seconds < 0:
            raise ValueError("older_than_seconds must be a non-negative integer")
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= 500:
            raise ValueError("limit must be between 1 and 500")
        timestamp = time.time() if now is None else float(now)
        cutoff = timestamp - older_than_seconds

        def read() -> list[dict[str, Any]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT owner_id,reservation_id,window_start,request_units,
                              reserved_tokens,state,run_id,agent_id,provider,model,
                              created_at,updated_at
                       FROM sofia_budget_reservations
                       WHERE owner_id=? AND state='reserved' AND created_at<=?
                       ORDER BY created_at ASC LIMIT ?""",
                    (owner_id, cutoff, limit),
                ).fetchall()
            return [dict(row) for row in rows]
        return await asyncio.to_thread(read)

    async def reconcile(
        self, *, owner_id: str, reservation_id: str, actual_tokens: int,
        evidence_reference: str, now: float | None = None,
    ) -> dict[str, Any]:
        """Settle an ambiguous reservation only against an authoritative usage record."""
        if not isinstance(evidence_reference, str) or not evidence_reference.strip():
            raise ValueError("authoritative evidence_reference is required")
        return await self.settle(
            owner_id=owner_id, reservation_id=reservation_id,
            actual_tokens=actual_tokens, now=now,
            settlement_source="provider_usage_reconciliation",
            settlement_reference=evidence_reference,
        )

    async def snapshot(self, *, owner_id: str, now: float | None = None) -> dict[str, Any]:
        self._validate_owner(owner_id)

        def read() -> dict[str, Any]:
            timestamp = time.time() if now is None else float(now)
            with self._connect() as db:
                policy = db.execute(
                    "SELECT * FROM sofia_budget_policies WHERE owner_id=?", (owner_id,)
                ).fetchone()
                if policy is None:
                    return {"owner_id": owner_id, "configured": False}
                start = int(timestamp // policy["window_seconds"]) * policy["window_seconds"]
                totals = db.execute("""
                    SELECT COALESCE(SUM(request_units),0) AS requests,
                           COALESCE(SUM(CASE WHEN state='reserved' THEN reserved_tokens
                                             WHEN state='settled' THEN actual_tokens ELSE 0 END),0) AS tokens,
                           SUM(CASE WHEN state='reserved' THEN 1 ELSE 0 END) AS active_reservations
                    FROM sofia_budget_reservations
                    WHERE owner_id=? AND window_start=? AND state IN ('reserved','settled')
                """, (owner_id, start)).fetchone()
            return {
                "owner_id": owner_id, "configured": True, "window_start": start,
                "window_seconds": policy["window_seconds"],
                "max_requests": policy["max_requests"], "used_requests": totals["requests"],
                "remaining_requests": None if policy["max_requests"] is None else max(0, policy["max_requests"] - totals["requests"]),
                "max_tokens": policy["max_tokens"], "reserved_or_used_tokens": totals["tokens"],
                "remaining_tokens": None if policy["max_tokens"] is None else max(0, policy["max_tokens"] - totals["tokens"]),
                "over_request_limit": policy["max_requests"] is not None and totals["requests"] > policy["max_requests"],
                "over_token_limit": policy["max_tokens"] is not None and totals["tokens"] > policy["max_tokens"],
                "active_reservations": totals["active_reservations"] or 0,
            }
        return await asyncio.to_thread(read)
