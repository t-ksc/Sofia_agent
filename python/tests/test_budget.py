from concurrent.futures import ThreadPoolExecutor
import asyncio

import pytest

from sofia_runtime.budget import (
    BudgetExceededError, BudgetPolicy, SQLiteBudgetLedger,
)


def run(coro):
    return asyncio.run(coro)


def test_reservation_settlement_and_release_are_idempotent(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    run(ledger.configure(BudgetPolicy("owner-a", 3600, max_requests=3, max_tokens=1000)))
    reserved = run(ledger.reserve(owner_id="owner-a", reservation_id="r1", reserved_tokens=400, now=100))
    assert reserved["state"] == "reserved"
    settled = run(ledger.settle(owner_id="owner-a", reservation_id="r1", actual_tokens=250, now=101))
    assert settled["state"] == "settled"
    assert run(ledger.settle(owner_id="owner-a", reservation_id="r1", actual_tokens=250, now=102)) == settled
    with pytest.raises(ValueError):
        run(ledger.settle(owner_id="owner-a", reservation_id="r1", actual_tokens=251))
    assert run(ledger.snapshot(owner_id="owner-a", now=103))["reserved_or_used_tokens"] == 250
    assert run(ledger.release(owner_id="owner-a", reservation_id="r1")) is False


def test_budget_limits_and_owner_isolation(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    run(ledger.configure(BudgetPolicy("owner-a", 3600, max_requests=1, max_tokens=100)))
    run(ledger.configure(BudgetPolicy("owner-b", 3600, max_requests=1, max_tokens=100)))
    run(ledger.reserve(owner_id="owner-a", reservation_id="a1", reserved_tokens=100, now=100))
    with pytest.raises(BudgetExceededError):
        run(ledger.reserve(owner_id="owner-a", reservation_id="a2", reserved_tokens=1, now=101))
    # Another owner has an independent quota.
    run(ledger.reserve(owner_id="owner-b", reservation_id="b1", reserved_tokens=100, now=100))
    assert run(ledger.snapshot(owner_id="owner-b", now=101))["used_requests"] == 1


def test_release_returns_capacity_and_window_rolls(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    run(ledger.configure(BudgetPolicy("owner", 60, max_requests=1, max_tokens=50)))
    run(ledger.reserve(owner_id="owner", reservation_id="first", reserved_tokens=50, now=61))
    assert run(ledger.release(owner_id="owner", reservation_id="first"))
    run(ledger.reserve(owner_id="owner", reservation_id="second", reserved_tokens=50, now=62))
    # A new fixed window gets a fresh allowance.
    run(ledger.reserve(owner_id="owner", reservation_id="third", reserved_tokens=50, now=120))
    assert run(ledger.snapshot(owner_id="owner", now=120))["used_requests"] == 1


def test_concurrent_reservations_cannot_oversubscribe(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    run(ledger.configure(BudgetPolicy("owner", 3600, max_requests=2, max_tokens=200)))
    def reserve(index):
        return run(ledger.reserve(
            owner_id="owner", reservation_id=f"r{index}", reserved_tokens=100, now=100,
        ))
    def attempt(index):
        try:
            reserve(index)
            return "accepted"
        except BudgetExceededError:
            return "rejected"
    with ThreadPoolExecutor(max_workers=8) as pool:
        outcomes = list(pool.map(attempt, range(8)))
    assert outcomes.count("accepted") == 2
    assert outcomes.count("rejected") == 6
    assert run(ledger.snapshot(owner_id="owner", now=100))["used_requests"] == 2


def test_invalid_values_and_missing_policy_fail_closed(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    with pytest.raises(BudgetExceededError):
        run(ledger.reserve(owner_id="owner", reservation_id="r1"))
    run(ledger.configure(BudgetPolicy("owner", 60, max_requests=0)))
    with pytest.raises(BudgetExceededError):
        run(ledger.reserve(owner_id="owner", reservation_id="r2"))
    with pytest.raises(ValueError):
        run(ledger.reserve(owner_id="owner", reservation_id="r3", reserved_tokens=-1))


def test_actual_usage_is_recorded_even_when_provider_exceeds_reservation(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    run(ledger.configure(BudgetPolicy("owner", 3600, max_requests=2, max_tokens=100)))
    run(ledger.reserve(owner_id="owner", reservation_id="r1", reserved_tokens=20, now=100))
    settled = run(ledger.settle(owner_id="owner", reservation_id="r1", actual_tokens=125, now=101))
    assert settled["state"] == "settled"
    snapshot = run(ledger.snapshot(owner_id="owner", now=102))
    assert snapshot["reserved_or_used_tokens"] == 125
    assert snapshot["over_token_limit"] is True


def test_default_policy_never_overwrites_owner_configured_limits(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    run(ledger.configure(BudgetPolicy("owner", 60, max_requests=3, max_tokens=300)))
    run(ledger.ensure_default_policy("owner"))
    snapshot = run(ledger.snapshot(owner_id="owner", now=10))
    assert snapshot["window_seconds"] == 60
    assert snapshot["max_requests"] == 3
    assert snapshot["max_tokens"] == 300



def test_active_reservations_are_owner_scoped_and_reconcilable(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    run(ledger.configure(BudgetPolicy("owner-a", 3600, max_requests=4, max_tokens=1000)))
    run(ledger.configure(BudgetPolicy("owner-b", 3600, max_requests=4, max_tokens=1000)))
    run(ledger.reserve(
        owner_id="owner-a", reservation_id="pending-a", reserved_tokens=300,
        run_id="run-a", agent_id="agent-a", provider="provider-a", model="model-a", now=100,
    ))
    run(ledger.reserve(
        owner_id="owner-b", reservation_id="pending-b", reserved_tokens=200, now=100,
    ))
    rows = run(ledger.list_active(owner_id="owner-a", older_than_seconds=10, now=120))
    assert len(rows) == 1
    assert rows[0]["reservation_id"] == "pending-a"
    assert rows[0]["run_id"] == "run-a"
    assert rows[0]["provider"] == "provider-a"
    assert run(ledger.list_active(owner_id="owner-a", older_than_seconds=30, now=120)) == []
    with pytest.raises(ValueError, match="evidence_reference"):
        run(ledger.reconcile(
            owner_id="owner-a", reservation_id="pending-a", actual_tokens=180,
            evidence_reference="",
        ))
    settled = run(ledger.reconcile(
        owner_id="owner-a", reservation_id="pending-a", actual_tokens=180,
        evidence_reference="provider-usage:req-123", now=121,
    ))
    assert settled["state"] == "settled"
    assert settled["settlement_source"] == "provider_usage_reconciliation"
    assert settled["settlement_reference"] == "provider-usage:req-123"
    assert run(ledger.list_active(owner_id="owner-a", now=122)) == []


def test_budget_schema_migrates_existing_reservation_table(tmp_path):
    import sqlite3

    database = str(tmp_path / "legacy-budget.sqlite3")
    with sqlite3.connect(database) as db:
        db.execute("""CREATE TABLE sofia_budget_policies (
            owner_id TEXT PRIMARY KEY, window_seconds INTEGER NOT NULL,
            max_requests INTEGER, max_tokens INTEGER, updated_at REAL NOT NULL
        )""")
        db.execute("""CREATE TABLE sofia_budget_reservations (
            owner_id TEXT NOT NULL, reservation_id TEXT NOT NULL,
            window_start INTEGER NOT NULL, request_units INTEGER NOT NULL,
            reserved_tokens INTEGER NOT NULL, actual_tokens INTEGER,
            state TEXT NOT NULL, created_at REAL NOT NULL, updated_at REAL NOT NULL,
            PRIMARY KEY(owner_id, reservation_id)
        )""")
    ledger = SQLiteBudgetLedger(database)
    run(ledger.configure(BudgetPolicy("owner", 3600, max_requests=2, max_tokens=500)))
    row = run(ledger.reserve(
        owner_id="owner", reservation_id="after-migration", reserved_tokens=100,
        run_id="run-migrated", provider="provider", model="model", now=100,
    ))
    assert row["run_id"] == "run-migrated"
    assert row["provider"] == "provider"



def test_terminal_reservation_id_cannot_authorize_a_second_dispatch(tmp_path):
    ledger = SQLiteBudgetLedger(str(tmp_path / "budget.sqlite3"))
    run(ledger.configure(BudgetPolicy("owner", 3600, max_requests=5, max_tokens=1000)))
    run(ledger.reserve(owner_id="owner", reservation_id="stable-id", reserved_tokens=100, now=100))
    assert run(ledger.release(owner_id="owner", reservation_id="stable-id")) is True
    with pytest.raises(ValueError, match="already terminal"):
        run(ledger.reserve(owner_id="owner", reservation_id="stable-id", reserved_tokens=100, now=101))

    run(ledger.reserve(owner_id="owner", reservation_id="settled-id", reserved_tokens=100, now=102))
    run(ledger.settle(owner_id="owner", reservation_id="settled-id", actual_tokens=80, now=103))
    with pytest.raises(ValueError, match="already terminal"):
        run(ledger.reserve(owner_id="owner", reservation_id="settled-id", reserved_tokens=100, now=104))
