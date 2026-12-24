"""Owner-scoped, idempotent ledger for provider-reported model usage.

Provider usage attribution and owner-scoped, idempotent persistence. Token counts
and prices are accepted only from trusted provider response metadata.
"""
from __future__ import annotations

import asyncio
import sqlite3
from contextvars import ContextVar, Token
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any


@dataclass(frozen=True, slots=True)
class UsageAttribution:
    principal_id: str | None
    run_id: str
    agent_id: str | None = None


_usage_attribution: ContextVar[UsageAttribution | None] = ContextVar(
    "sofia_usage_attribution", default=None,
)


def set_usage_attribution(attribution: UsageAttribution) -> Token:
    return _usage_attribution.set(attribution)


def reset_usage_attribution(token: Token) -> None:
    _usage_attribution.reset(token)


def get_usage_attribution() -> UsageAttribution | None:
    return _usage_attribution.get()


@dataclass(frozen=True, slots=True)
class ProviderUsage:
    principal_id: str
    idempotency_key: str
    provider: str
    model: str
    run_id: str
    agent_id: str | None = None
    request_id: str | None = None
    input_tokens: int | None = None
    output_tokens: int | None = None
    total_tokens: int | None = None
    cost_amount: str | None = None
    cost_currency: str | None = None


def _non_negative_int(value: int | None, field: str) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"{field} must be a non-negative integer or None")
    return value


def _validated_cost(amount: str | None, currency: str | None) -> tuple[str | None, str | None]:
    if amount is None and currency is None:
        return None, None
    if amount is None or currency is None:
        raise ValueError("cost_amount and cost_currency must be supplied together")
    try:
        value = Decimal(amount)
    except (InvalidOperation, TypeError) as exc:
        raise ValueError("cost_amount must be a finite non-negative decimal") from exc
    if not value.is_finite() or value < 0:
        raise ValueError("cost_amount must be a finite non-negative decimal")
    if not isinstance(currency, str) or len(currency) != 3 or not currency.isalpha():
        raise ValueError("cost_currency must be a three-letter currency code")
    return format(value, "f"), currency.upper()


class SQLiteProviderUsageLedger:
    """Persist usage observations once, isolated by authenticated principal.

    Callers must construct ProviderUsage from trusted provider responses and
    authenticated runtime context. Client-submitted usage/cost values are not
    an authoritative accounting source.
    """

    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sofia_provider_usage (
                    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                    principal_id TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    agent_id TEXT,
                    request_id TEXT,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    total_tokens INTEGER,
                    cost_amount TEXT,
                    cost_currency TEXT,
                    created_at REAL NOT NULL DEFAULT (CAST(strftime('%s','now') AS REAL)),
                    UNIQUE(principal_id, idempotency_key)
                )
            """)
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_provider_usage_owner_run "
                "ON sofia_provider_usage(principal_id, run_id)"
            )
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_provider_usage_owner_agent "
                "ON sofia_provider_usage(principal_id, run_id, agent_id)"
            )

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    async def record(self, usage: ProviderUsage) -> bool:
        required = (usage.principal_id, usage.idempotency_key, usage.provider,
                    usage.model, usage.run_id)
        if any(not isinstance(value, str) or not value.strip() for value in required):
            raise ValueError("principal, idempotency key, provider, model and run are required")
        input_tokens = _non_negative_int(usage.input_tokens, "input_tokens")
        output_tokens = _non_negative_int(usage.output_tokens, "output_tokens")
        total_tokens = _non_negative_int(usage.total_tokens, "total_tokens")
        if total_tokens is None and input_tokens is not None and output_tokens is not None:
            total_tokens = input_tokens + output_tokens
        if (total_tokens is not None and input_tokens is not None and output_tokens is not None
                and total_tokens < input_tokens + output_tokens):
            raise ValueError("total_tokens cannot be less than input_tokens + output_tokens")
        cost_amount, cost_currency = _validated_cost(usage.cost_amount, usage.cost_currency)

        def write() -> bool:
            with self._connect() as db:
                cursor = db.execute(
                    """INSERT OR IGNORE INTO sofia_provider_usage
                       (principal_id,idempotency_key,provider,model,run_id,agent_id,
                        request_id,input_tokens,output_tokens,total_tokens,cost_amount,cost_currency)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (usage.principal_id, usage.idempotency_key, usage.provider,
                     usage.model, usage.run_id, usage.agent_id, usage.request_id,
                     input_tokens, output_tokens, total_tokens, cost_amount, cost_currency),
                )
                return cursor.rowcount == 1

        return await asyncio.to_thread(write)

    async def summary(self, *, principal_id: str, run_id: str) -> dict[str, Any]:
        if not principal_id.strip() or not run_id.strip():
            raise ValueError("principal_id and run_id are required")

        def read() -> dict[str, Any]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT agent_id, COUNT(*) AS requests,
                              SUM(input_tokens) AS input_tokens,
                              SUM(output_tokens) AS output_tokens,
                              SUM(total_tokens) AS total_tokens,
                              SUM(CASE WHEN cost_amount IS NOT NULL THEN 1 ELSE 0 END) AS priced_requests
                       FROM sofia_provider_usage
                       WHERE principal_id=? AND run_id=?
                       GROUP BY agent_id ORDER BY agent_id""",
                    (principal_id, run_id),
                ).fetchall()
                cost_rows = db.execute(
                    """SELECT cost_currency, cost_amount
                       FROM sofia_provider_usage
                       WHERE principal_id=? AND run_id=? AND cost_amount IS NOT NULL
                       ORDER BY cost_currency, sequence""",
                    (principal_id, run_id),
                ).fetchall()
                total_requests = db.execute(
                    "SELECT COUNT(*) FROM sofia_provider_usage WHERE principal_id=? AND run_id=?",
                    (principal_id, run_id),
                ).fetchone()[0]
            cost_totals: dict[str, Decimal] = {}
            for row in cost_rows:
                currency = str(row["cost_currency"])
                cost_totals[currency] = cost_totals.get(currency, Decimal("0")) + Decimal(row["cost_amount"])
            return {
                "run_id": run_id,
                "requests": int(total_requests),
                "agents": [
                    {
                        "agent_id": row["agent_id"],
                        "requests": int(row["requests"]),
                        "input_tokens": row["input_tokens"],
                        "output_tokens": row["output_tokens"],
                        "total_tokens": row["total_tokens"],
                        "priced_requests": int(row["priced_requests"]),
                        "unpriced_requests": int(row["requests"]) - int(row["priced_requests"]),
                    }
                    for row in rows
                ],
                "reported_costs_by_currency": [
                    {"currency": currency, "amount": format(amount, "f")}
                    for currency, amount in sorted(cost_totals.items())
                ],
                "cost_is_complete": all(
                    int(row["requests"]) == int(row["priced_requests"]) for row in rows
                ),
                "note": "Only provider-reported costs are included; missing prices are not zero.",
            }

        return await asyncio.to_thread(read)
