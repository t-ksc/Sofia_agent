"""Owner-scoped atomic request/token budget reservations.

This is an admission-control primitive, not yet wired into provider dispatch.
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
                    created_at REAL NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY(owner_id, reservation_id)
                )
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
                     actual_tokens,state,created_at,updated_at)
                    VALUES(?,?,?,?,?,NULL,'reserved',?,?)
                """, (owner_id, reservation_id, window_start, request_units, reserved_tokens, timestamp, timestamp))
                row = db.execute(
                    "SELECT * FROM sofia_budget_reservations WHERE owner_id=? AND reservation_id=?",
                    (owner_id, reservation_id),
                ).fetchone()
                db.execute("COMMIT")
                return dict(row)
        return await asyncio.to_thread(write)

    async def settle(
        self, *, owner_id: str, reservation_id: str, actual_tokens: int,
        now: float | None = None,
    ) -> dict[str, Any]:
        self._validate_owner(owner_id)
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
                policy = db.execute(
                    "SELECT max_tokens FROM sofia_budget_policies WHERE owner_id=?", (owner_id,)
                ).fetchone()
                if actual_tokens > row["reserved_tokens"]:
                    other = db.execute("""
                        SELECT COALESCE(SUM(CASE WHEN state='reserved' THEN reserved_tokens
                                                 WHEN state='settled' THEN actual_tokens ELSE 0 END),0)
                        FROM sofia_budget_reservations
                        WHERE owner_id=? AND window_start=? AND reservation_id<>?
                          AND state IN ('reserved','settled')
                    """, (owner_id, row["window_start"], reservation_id)).fetchone()[0]
                    if policy and policy["max_tokens"] is not None and other + actual_tokens > policy["max_tokens"]:
                        db.execute("ROLLBACK")
                        raise BudgetExceededError("Actual token usage exceeds remaining token budget")
                db.execute("""
                    UPDATE sofia_budget_reservations
                    SET actual_tokens=?,state='settled',updated_at=?
                    WHERE owner_id=? AND reservation_id=?
                """, (actual_tokens, timestamp, owner_id, reservation_id))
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
                "active_reservations": totals["active_reservations"] or 0,
            }
        return await asyncio.to_thread(read)
