import asyncio
import json

import httpx
import pytest

from sofia_runtime.provider import (
    ModelConfig, OpenAICompatiblePlanner, OpenAICompatibleProvider, ProviderError,
)


def test_provider_parses_openai_compatible_response() -> None:
    async def scenario():
        async def handler(request):
            assert request.headers["authorization"] == "Bearer test-secret"
            body = json.loads(request.content)
            assert body["model"] == "test-model"
            return httpx.Response(200, json={"choices":[{"message":{"content":"hello"}}]})
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "test-secret", "test-model"),
            client=client,
        )
        assert await provider.complete([{"role":"user","content":"hi"}]) == "hello"
        await client.aclose()
    asyncio.run(scenario())


def test_provider_rejects_http_auth_failure_without_leaking_secret() -> None:
    async def scenario():
        client = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda _request: httpx.Response(401, text="unauthorized")
        ))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "never-log-this", "test-model"),
            client=client,
        )
        with pytest.raises(ProviderError) as caught:
            await provider.complete([{"role":"user","content":"hi"}])
        assert "never-log-this" not in str(caught.value)
        assert caught.value.status_code == 401
        await client.aclose()
    asyncio.run(scenario())


def test_planner_rejects_tools_not_in_runtime_catalog() -> None:
    async def scenario():
        async def handler(_request):
            return httpx.Response(200, json={"choices":[{"message":{"content":json.dumps({
                "strategy":"test","reason":"no","steps":[
                    {"id":"s1","objective":"do","tool":"terminal.unknown","input":{}}
                ]
            })}}]})
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "key", "model"), client=client
        )
        planner = OpenAICompatiblePlanner(provider)
        with pytest.raises(ProviderError, match="unavailable tool"):
            await planner.plan("task", available_tools=[{"name":"workspace.read_file"}])
        await client.aclose()
    asyncio.run(scenario())


def test_model_verifier_returns_structured_evidence_verdict() -> None:
    from sofia_runtime.brain import ExecutionPlan, PlanStep, ToolCall
    from sofia_runtime.provider import OpenAICompatibleVerifier

    async def scenario():
        async def handler(request):
            body = json.loads(request.content)
            assert "observations" in body["messages"][1]["content"]
            return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps({
                "passed": True, "summary": "Observed output matches the request",
                "evidence": ["step-1"],
            })}}]})
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "key", "model"), client=client
        )
        plan = ExecutionPlan("test", "reason", (
            PlanStep("step-1", "read", ToolCall("workspace.read_file", {"path": "README.md"})),
        ))
        verdict = await OpenAICompatibleVerifier(provider).verify(
            "read README", plan, [{"step_id": "step-1", "ok": True, "data": {"content": "hello"}}]
        )
        assert verdict.passed
        assert verdict.evidence == ("step-1",)
        await client.aclose()
    asyncio.run(scenario())


def test_model_verifier_fails_closed_on_malformed_response() -> None:
    from sofia_runtime.brain import ExecutionPlan
    from sofia_runtime.provider import OpenAICompatibleVerifier

    async def scenario():
        client = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda _request: httpx.Response(200, json={
                "choices": [{"message": {"content": "probably done"}}]
            })
        ))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "key", "model"), client=client
        )
        with pytest.raises(ProviderError, match="valid JSON"):
            await OpenAICompatibleVerifier(provider).verify(
                "task", ExecutionPlan("test", "", ()), []
            )
        await client.aclose()
    asyncio.run(scenario())


def test_provider_reports_only_trusted_usage_with_brain_attribution():
    from sofia_runtime.usage import (
        UsageAttribution, reset_usage_attribution, set_usage_attribution,
    )

    async def scenario():
        captured = []

        async def handler(_request):
            return httpx.Response(
                200,
                headers={"x-request-id": "req-usage-123"},
                json={
                    "id": "completion-123",
                    "model": "provider-model",
                    "choices": [{"message": {"content": "hello"}}],
                    "usage": {
                        "prompt_tokens": 120,
                        "completion_tokens": 30,
                        "total_tokens": 150,
                        "cost": 0.0025,
                        "currency": "USD",
                    },
                },
            )

        async def observe(event):
            captured.append(event)

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider = OpenAICompatibleProvider(
            ModelConfig("test-provider", "https://example.test/v1", "secret", "configured-model"),
            client=client,
            on_usage=observe,
        )
        token = set_usage_attribution(
            UsageAttribution("owner-1", "run-usage-1", "agent-research"),
        )
        try:
            assert await provider.complete([{"role": "user", "content": "hi"}]) == "hello"
        finally:
            reset_usage_attribution(token)
            await client.aclose()

        assert len(captured) == 1
        assert captured[0]["principal_id"] == "owner-1"
        assert captured[0]["run_id"] == "run-usage-1"
        assert captured[0]["agent_id"] == "agent-research"
        assert captured[0]["request_id"] == "req-usage-123"
        assert captured[0]["input_tokens"] == 120
        assert captured[0]["output_tokens"] == 30
        assert captured[0]["total_tokens"] == 150
        assert captured[0]["cost_amount"] == "0.0025"
        assert captured[0]["cost_currency"] == "USD"

    asyncio.run(scenario())


def test_provider_marks_missing_usage_as_unknown_not_zero():
    from sofia_runtime.usage import UsageAttribution, reset_usage_attribution, set_usage_attribution

    async def scenario():
        captured = []

        async def observe(event):
            captured.append(event)

        client = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda _request: httpx.Response(200, json={
                "choices": [{"message": {"content": "hello"}}]
            })
        ))
        provider = OpenAICompatibleProvider(
            ModelConfig("test-provider", "https://example.test/v1", "secret", "model"),
            client=client, on_usage=observe,
        )
        token = set_usage_attribution(UsageAttribution("owner", "run", "agent"))
        try:
            await provider.complete([{"role": "user", "content": "hi"}])
        finally:
            reset_usage_attribution(token)
            await client.aclose()
        assert len(captured) == 1
        assert captured[0]["input_tokens"] is None
        assert captured[0]["output_tokens"] is None
        assert captured[0]["total_tokens"] is None
        assert captured[0]["cost_amount"] is None
        assert captured[0]["cost_currency"] is None

    asyncio.run(scenario())


def test_brain_run_propagates_owner_run_and_agent_to_provider_usage():
    from sofia_runtime.brain import SofiaBrain
    from sofia_runtime.security import ExecutionPolicy
    from sofia_runtime.tools import RegistryToolGateway, ToolRegistry
    from sofia_runtime.provider import OpenAICompatiblePlanner

    async def scenario():
        captured = []

        async def handler(_request):
            return httpx.Response(200, json={
                "id": "plan-request",
                "choices": [{"message": {"content": json.dumps({
                    "strategy": "empty-plan", "reason": "No tools needed", "steps": [],
                })}}],
                "usage": {"prompt_tokens": 8, "completion_tokens": 4, "total_tokens": 12},
            })

        async def observe(event):
            captured.append(event)

        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "secret", "model"),
            client=client, on_usage=observe,
        )
        brain = SofiaBrain(
            planner=OpenAICompatiblePlanner(provider),
            gateway=RegistryToolGateway(
                registry=ToolRegistry([]), policy=ExecutionPolicy(),
            ),
        )
        try:
            result = await brain.run(
                "do nothing", principal_id="owner-7", run_id="run-7", agent_id="agent-9",
            )
        finally:
            await client.aclose()
        assert result.completed is True
        assert len(captured) == 1
        assert captured[0]["principal_id"] == "owner-7"
        assert captured[0]["run_id"] == "run-7"
        assert captured[0]["agent_id"] == "agent-9"

    asyncio.run(scenario())


def test_provider_records_usage_even_when_completion_content_is_invalid():
    from sofia_runtime.usage import UsageAttribution, reset_usage_attribution, set_usage_attribution

    async def scenario():
        captured = []

        async def observe(event):
            captured.append(event)

        client = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda _request: httpx.Response(200, json={
                "usage": {"prompt_tokens": 7, "completion_tokens": 2, "total_tokens": 9},
                "choices": [{"message": {"content": ""}}],
            })
        ))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "secret", "model"),
            client=client, on_usage=observe,
        )
        token = set_usage_attribution(UsageAttribution("owner", "run", "agent"))
        try:
            with pytest.raises(ProviderError, match="empty content"):
                await provider.complete([{"role": "user", "content": "hi"}])
        finally:
            reset_usage_attribution(token)
            await client.aclose()
        assert len(captured) == 1
        assert captured[0]["total_tokens"] == 9

    asyncio.run(scenario())


def test_provider_reserves_before_dispatch_and_settles_reported_tokens():
    from sofia_runtime.usage import UsageAttribution, reset_usage_attribution, set_usage_attribution

    async def scenario():
        events = []
        async def reserve(event):
            events.append(("reserve", event))
            return event["reservation_id"]
        async def settle(event):
            events.append(("settle", event))
        async def handler(request):
            assert any(kind == "reserve" for kind, _ in events)
            return httpx.Response(200, json={
                "choices": [{"message": {"content": "ok"}}],
                "usage": {"prompt_tokens": 21, "completion_tokens": 9, "total_tokens": 30},
            })
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "secret", "model"),
            client=client, on_budget_reserve=reserve, on_budget_settle=settle,
        )
        token = set_usage_attribution(UsageAttribution("owner-budget", "run-budget", "agent"))
        try:
            assert await provider.complete([{"role": "user", "content": "hello"}], max_tokens=64) == "ok"
        finally:
            reset_usage_attribution(token)
            await client.aclose()
        assert [kind for kind, _ in events] == ["reserve", "settle"]
        reservation = events[0][1]
        settlement = events[1][1]
        assert reservation["principal_id"] == "owner-budget"
        assert reservation["reserved_tokens"] >= 64 + len("hello".encode("utf-8"))
        assert settlement["reservation_id"] == reservation["reservation_id"]
        assert settlement["actual_tokens"] == 30

    asyncio.run(scenario())


def test_provider_releases_reservation_after_definite_client_rejection():
    from sofia_runtime.usage import UsageAttribution, reset_usage_attribution, set_usage_attribution

    async def scenario():
        events = []
        async def reserve(event):
            events.append(("reserve", event))
            return event["reservation_id"]
        async def release(event):
            events.append(("release", event))
        client = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda _request: httpx.Response(400, json={"error": "invalid"})
        ))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "secret", "model"),
            client=client, on_budget_reserve=reserve, on_budget_release=release,
        )
        token = set_usage_attribution(UsageAttribution("owner-budget", "run-budget", "agent"))
        try:
            with pytest.raises(ProviderError, match="rejected"):
                await provider.complete([{"role": "user", "content": "hello"}])
        finally:
            reset_usage_attribution(token)
            await client.aclose()
        assert [kind for kind, _ in events] == ["reserve", "release"]
        assert events[0][1]["reservation_id"] == events[1][1]["reservation_id"]

    asyncio.run(scenario())
