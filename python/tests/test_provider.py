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
