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


def test_provider_accepts_inline_screenshot_image_content() -> None:
    async def scenario():
        async def handler(request):
            body = json.loads(request.content)
            content = body["messages"][0]["content"]
            assert content[0] == {"type": "text", "text": "Describe this browser screenshot"}
            assert content[1]["type"] == "image_url"
            assert content[1]["image_url"]["url"] == "data:image/png;base64,cG5n"
            return httpx.Response(200, json={"choices": [{"message": {"content": "A page with a button"}}]})
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "key", "vision-model"), client=client
        )
        result = await provider.complete([{
            "role": "user",
            "content": [
                {"type": "text", "text": "Describe this browser screenshot"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,cG5n"}},
            ],
        }])
        assert result == "A page with a button"
        await client.aclose()
    asyncio.run(scenario())


def test_provider_rejects_remote_image_urls_in_multimodal_messages() -> None:
    async def scenario():
        client = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda _request: httpx.Response(500)
        ))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "key", "model"), client=client
        )
        with pytest.raises(ValueError, match="inline PNG"):
            await provider.complete([{
                "role": "user",
                "content": [{"type": "image_url", "image_url": {"url": "https://example.com/image.png"}}],
            }])
        await client.aclose()
    asyncio.run(scenario())


def test_planner_inspects_browser_screenshot_with_vision_model() -> None:
    from sofia_runtime.provider import OpenAICompatiblePlanner

    async def scenario():
        async def handler(request):
            body = json.loads(request.content)
            content = body["messages"][1]["content"]
            assert content[0]["type"] == "text"
            assert content[1]["image_url"]["url"] == "data:image/png;base64,cG5n"
            return httpx.Response(200, json={"choices": [{"message": {"content": "Visible: Sign in button at upper right."}}]})
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "key", "vision-model"), client=client
        )
        result = await OpenAICompatiblePlanner(provider).inspect_screenshot("cG5n")
        assert "Sign in" in result
        await client.aclose()
    asyncio.run(scenario())


def test_planner_rejects_invalid_screenshot_before_provider_call() -> None:
    from sofia_runtime.provider import OpenAICompatiblePlanner

    async def scenario():
        client = httpx.AsyncClient(transport=httpx.MockTransport(
            lambda _request: (_ for _ in ()).throw(AssertionError("provider must not be called"))
        ))
        provider = OpenAICompatibleProvider(
            ModelConfig("test", "https://example.test/v1", "key", "model"), client=client
        )
        with pytest.raises(ValueError, match="valid base64"):
            await OpenAICompatiblePlanner(provider).inspect_screenshot("not base64!")
        await client.aclose()
    asyncio.run(scenario())
