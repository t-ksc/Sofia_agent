import asyncio

import pytest

from sofia_runtime.usage import ProviderUsage, SQLiteProviderUsageLedger


def test_usage_ledger_is_idempotent_and_aggregates_per_agent(tmp_path):
    async def scenario():
        ledger = SQLiteProviderUsageLedger(str(tmp_path / "usage.sqlite3"))
        item = ProviderUsage(
            principal_id="owner-a", idempotency_key="provider-request-1",
            provider="openai-compatible", model="model-a", run_id="run-1",
            agent_id="researcher", request_id="req-1",
            input_tokens=100, output_tokens=25, total_tokens=125,
            cost_amount="0.0042", cost_currency="usd",
        )
        assert await ledger.record(item) is True
        assert await ledger.record(item) is False
        summary = await ledger.summary(principal_id="owner-a", run_id="run-1")
        assert summary["requests"] == 1
        assert summary["agents"][0]["agent_id"] == "researcher"
        assert summary["agents"][0]["total_tokens"] == 125
        assert summary["reported_costs_by_currency"] == [
            {"currency": "USD", "amount": "0.0042"}
        ]
        assert summary["cost_is_complete"] is True
    asyncio.run(scenario())


def test_usage_ledger_never_treats_missing_price_as_zero(tmp_path):
    async def scenario():
        ledger = SQLiteProviderUsageLedger(str(tmp_path / "usage.sqlite3"))
        await ledger.record(ProviderUsage(
            principal_id="owner-a", idempotency_key="request-no-price",
            provider="compatible", model="model-a", run_id="run-1",
            agent_id="builder", input_tokens=12, output_tokens=8,
        ))
        summary = await ledger.summary(principal_id="owner-a", run_id="run-1")
        assert summary["reported_costs_by_currency"] == []
        assert summary["cost_is_complete"] is False
        assert summary["agents"][0]["unpriced_requests"] == 1
    asyncio.run(scenario())


def test_usage_ledger_isolates_principals_even_with_same_idempotency_key(tmp_path):
    async def scenario():
        ledger = SQLiteProviderUsageLedger(str(tmp_path / "usage.sqlite3"))
        base = dict(
            idempotency_key="same-key", provider="compatible", model="model",
            run_id="run-1", input_tokens=1, output_tokens=2,
        )
        assert await ledger.record(ProviderUsage(principal_id="owner-a", **base))
        assert await ledger.record(ProviderUsage(principal_id="owner-b", **base))
        assert (await ledger.summary(principal_id="owner-a", run_id="run-1"))["requests"] == 1
        assert (await ledger.summary(principal_id="owner-b", run_id="run-1"))["requests"] == 1
        assert (await ledger.summary(principal_id="owner-c", run_id="run-1"))["requests"] == 0
    asyncio.run(scenario())


@pytest.mark.parametrize("kwargs", [
    {"input_tokens": -1},
    {"output_tokens": 1.5},
    {"total_tokens": True},
    {"input_tokens": 5, "output_tokens": 5, "total_tokens": 9},
    {"cost_amount": "-0.1", "cost_currency": "USD"},
    {"cost_amount": "NaN", "cost_currency": "USD"},
    {"cost_amount": "1.0"},
])
def test_usage_ledger_rejects_invalid_provider_values(tmp_path, kwargs):
    async def scenario():
        ledger = SQLiteProviderUsageLedger(str(tmp_path / "usage.sqlite3"))
        values = dict(
            principal_id="owner", idempotency_key="bad", provider="compatible",
            model="model", run_id="run",
        )
        values.update(kwargs)
        with pytest.raises(ValueError):
            await ledger.record(ProviderUsage(**values))
    asyncio.run(scenario())


def test_usage_ledger_sums_decimal_costs_without_float_rounding(tmp_path):
    async def scenario():
        ledger = SQLiteProviderUsageLedger(str(tmp_path / "usage.sqlite3"))
        for key, amount in [("one", "0.1"), ("two", "0.2")]:
            await ledger.record(ProviderUsage(
                principal_id="owner", idempotency_key=key,
                provider="provider", model="model", run_id="run",
                cost_amount=amount, cost_currency="USD",
            ))
        summary = await ledger.summary(principal_id="owner", run_id="run")
        assert summary["reported_costs_by_currency"] == [
            {"currency": "USD", "amount": "0.3"}
        ]
        assert summary["cost_is_complete"] is True
    asyncio.run(scenario())
