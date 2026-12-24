"""OpenAI-compatible model transport with bounded retries and typed failures."""
from __future__ import annotations

import asyncio
import json
import random
from dataclasses import dataclass
from typing import Any

import httpx


class ProviderError(RuntimeError):
    def __init__(self, message: str, *, retryable: bool = False, status_code: int | None = None) -> None:
        super().__init__(message)
        self.retryable = retryable
        self.status_code = status_code


@dataclass(frozen=True, slots=True)
class ModelConfig:
    name: str
    base_url: str
    api_key: str
    model: str
    timeout_seconds: float = 90
    max_retries: int = 2
    max_response_bytes: int = 2_000_000


class OpenAICompatibleProvider:
    """Works with OpenAI-compatible endpoints; never logs API keys or prompt bodies."""
    def __init__(self, config: ModelConfig, *, client: httpx.AsyncClient | None = None) -> None:
        if not config.base_url.startswith(("https://", "http://")):
            raise ValueError("Provider base_url must be HTTP(S)")
        if not config.api_key or not config.model:
            raise ValueError("Provider API key and model are required")
        self.config = config
        self._client = client

    async def complete(self, messages: list[dict[str, Any]], *,
                       temperature: float = 0.2, max_tokens: int = 4096) -> str:
        if not messages:
            raise ValueError("At least one model message is required")
        for message in messages:
            if not isinstance(message, dict) or message.get("role") not in {"system", "user", "assistant", "tool"}:
                raise ValueError("Messages must contain supported roles")
            content = message.get("content")
            if isinstance(content, str):
                continue
            if not isinstance(content, list) or message["role"] not in {"user"}:
                raise ValueError("Only user messages may contain multimodal content")
            if not content or len(content) > 32:
                raise ValueError("Multimodal content must contain 1 to 32 parts")
            for part in content:
                if not isinstance(part, dict) or part.get("type") not in {"text", "image_url"}:
                    raise ValueError("Unsupported multimodal content part")
                if part["type"] == "text":
                    if not isinstance(part.get("text"), str):
                        raise ValueError("Text content parts require a string")
                else:
                    image_url = part.get("image_url")
                    if not isinstance(image_url, dict) or not isinstance(image_url.get("url"), str):
                        raise ValueError("Image content parts require an image_url")
                    url = image_url["url"]
                    if not url.startswith(("data:image/png;base64,", "data:image/jpeg;base64,", "data:image/webp;base64,")):
                        raise ValueError("Only inline PNG, JPEG, or WebP image data is supported")
                    if len(url) > 12_000_000:
                        raise ValueError("Inline image exceeds the provider input size limit")
        payload = {
            "model": self.config.model,
            "messages": messages,
            "temperature": max(0.0, min(float(temperature), 2.0)),
            "max_tokens": max(1, min(int(max_tokens), 32768)),
        }
        headers = {"Authorization": f"Bearer {self.config.api_key}",
                   "Content-Type": "application/json"}
        own_client = self._client is None
        client = self._client or httpx.AsyncClient(timeout=self.config.timeout_seconds)
        try:
            for attempt in range(max(0, min(self.config.max_retries, 5)) + 1):
                try:
                    response = await client.post(
                        self.config.base_url.rstrip("/") + "/chat/completions",
                        headers=headers, json=payload,
                    )
                except (httpx.TimeoutException, httpx.NetworkError) as exc:
                    if attempt >= max(0, min(self.config.max_retries, 5)):
                        raise ProviderError("Model provider transport failed", retryable=True) from exc
                    await asyncio.sleep(min(4.0, 0.25 * (2 ** attempt) + random.random() * 0.1))
                    continue
                if response.status_code == 429 or response.status_code >= 500:
                    if attempt < max(0, min(self.config.max_retries, 5)):
                        retry_after = response.headers.get("retry-after", "")
                        try:
                            delay = min(8.0, max(0.0, float(retry_after)))
                        except ValueError:
                            delay = min(4.0, 0.25 * (2 ** attempt) + random.random() * 0.1)
                        await asyncio.sleep(delay)
                        continue
                    raise ProviderError(
                        f"Model provider returned HTTP {response.status_code}",
                        retryable=True, status_code=response.status_code,
                    )
                if response.is_error:
                    raise ProviderError(
                        f"Model provider rejected the request (HTTP {response.status_code})",
                        status_code=response.status_code,
                    )
                if len(response.content) > self.config.max_response_bytes:
                    raise ProviderError("Model provider response exceeded size limit")
                try:
                    data = response.json()
                    content = data["choices"][0]["message"]["content"]
                except (ValueError, KeyError, IndexError, TypeError) as exc:
                    raise ProviderError("Model provider returned an invalid chat-completion response") from exc
                if not isinstance(content, str) or not content.strip():
                    raise ProviderError("Model provider returned empty content")
                return content
            raise ProviderError("Model provider retries exhausted", retryable=True)
        finally:
            if own_client:
                await client.aclose()


class OpenAICompatiblePlanner:
    """Translate model JSON into a strictly validated Brain execution plan."""
    def __init__(self, provider: OpenAICompatibleProvider, *, system_prompt: str | None = None) -> None:
        self.provider = provider
        self.system_prompt = system_prompt or (
            "You are Sofia's planning engine. Return ONLY JSON with keys strategy, reason, steps. "
            "Each step has id, objective, tool, input, and optional dependencies. "
            "Use only tools listed by the runtime. Never claim a tool ran unless it is in the plan."
        )

    async def inspect_screenshot(self, image_base64: str, *,
                                 media_type: str = "image/png") -> str:
        """Describe visible UI from a browser screenshot using a vision-capable model."""
        import base64
        import binascii

        if media_type not in {"image/png", "image/jpeg", "image/webp"}:
            raise ValueError("Screenshot media_type must be PNG, JPEG, or WebP")
        if not isinstance(image_base64, str) or not image_base64 or len(image_base64) > 11_999_900:
            raise ValueError("Screenshot data is empty or exceeds the size limit")
        try:
            decoded = base64.b64decode(image_base64, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ValueError("Screenshot must be valid base64 data") from exc
        if not decoded or len(decoded) > 9_000_000:
            raise ValueError("Screenshot data is empty or exceeds the decoded size limit")
        return await self.provider.complete([
            {"role": "system", "content": (
                "You are Sofia's visual browser observer. Describe only visible UI facts: "
                "controls, labels, dialogs, page state, and approximate element positions. "
                "Do not infer that an action has occurred or that hidden content exists."
            )},
            {"role": "user", "content": [
                {"type": "text", "text": "Inspect this browser screenshot and report visible interactive elements."},
                {"type": "image_url", "image_url": {
                    "url": f"data:{media_type};base64,{image_base64}"
                }},
            ]},
        ], temperature=0.0, max_tokens=2048)

    async def plan(self, task: str, *, available_tools: list[dict[str, Any]]) -> Any:
        from .brain import ExecutionPlan, PlanStep, ToolCall
        raw = await self.provider.complete([
            {"role": "system", "content": self.system_prompt},
            {"role": "user", "content": json.dumps({
                "task": task, "available_tools": available_tools,
                "required_output_schema": {
                    "strategy": "string", "reason": "string",
                    "steps": [{"id": "string", "objective": "string", "tool": "string",
                               "input": "object", "dependencies": ["step-id"]}],
                },
            }, ensure_ascii=False)},
        ], temperature=0.1, max_tokens=8192)
        candidate = raw.strip()
        if candidate.startswith("```"):
            candidate = candidate.split("\n", 1)[-1]
            if candidate.endswith("```"):
                candidate = candidate[:-3].strip()
            if candidate.startswith("json"):
                candidate = candidate[4:].strip()
        try:
            data = json.loads(candidate)
        except json.JSONDecodeError as exc:
            raise ProviderError("Planner response was not valid JSON") from exc
        if not isinstance(data, dict) or not isinstance(data.get("steps"), list):
            raise ProviderError("Planner response did not match the execution-plan schema")
        known_tools = {item["name"] for item in available_tools}
        steps = []
        seen: set[str] = set()
        for item in data["steps"]:
            if not isinstance(item, dict):
                raise ProviderError("Planner step must be an object")
            step_id, tool, tool_input = item.get("id"), item.get("tool"), item.get("input")
            if not isinstance(step_id, str) or not step_id or step_id in seen:
                raise ProviderError("Planner returned a missing or duplicate step id")
            if tool not in known_tools:
                raise ProviderError(f"Planner requested unavailable tool: {tool}")
            if not isinstance(tool_input, dict):
                raise ProviderError(f"Planner input must be an object for step {step_id}")
            dependencies = item.get("dependencies", [])
            if not isinstance(dependencies, list) or any(not isinstance(dep, str) for dep in dependencies):
                raise ProviderError(f"Planner dependencies are invalid for step {step_id}")
            seen.add(step_id)
            steps.append(PlanStep(step_id, str(item.get("objective", "")),
                                  ToolCall(tool, tool_input), tuple(dependencies)))
        return ExecutionPlan(str(data.get("strategy", "model-plan")),
                             str(data.get("reason", "")), tuple(steps))


class OpenAICompatibleVerifier:
    """Ask the configured model to assess completion against observed tool evidence.

    The verifier can reject a run, but cannot execute tools or alter the plan.
    Malformed or ambiguous responses fail closed.
    """
    def __init__(self, provider: OpenAICompatibleProvider) -> None:
        self.provider = provider

    async def verify(self, task: str, plan: Any,
                     observations: list[dict[str, Any]]) -> Any:
        from .brain import VerificationResult
        payload = {
            "task": task,
            "plan": {
                "strategy": plan.strategy,
                "reason": plan.reason,
                "steps": [
                    {"id": step.id, "objective": step.objective,
                     "tool": step.call.tool, "input": step.call.input}
                    for step in plan.steps
                ],
            },
            "observations": observations,
            "instruction": (
                "Judge only whether the task is demonstrably complete from the observations. "
                "Do not assume actions succeeded beyond recorded evidence. "
                "Return JSON only: {passed:boolean, summary:string, evidence:[string]}. "
                "If evidence is insufficient, set passed=false."
            ),
        }
        raw = await self.provider.complete([
            {"role": "system", "content": "You are a strict, evidence-based task verifier. Return only JSON."},
            {"role": "user", "content": json.dumps(payload, ensure_ascii=False, default=str)},
        ], temperature=0.0, max_tokens=2048)
        try:
            result = json.loads(raw.strip())
        except json.JSONDecodeError as exc:
            raise ProviderError("Verifier response was not valid JSON") from exc
        if not isinstance(result, dict) or not isinstance(result.get("passed"), bool):
            raise ProviderError("Verifier response must include a boolean passed field")
        summary = result.get("summary")
        evidence = result.get("evidence", [])
        if not isinstance(summary, str) or not isinstance(evidence, list) or any(
            not isinstance(item, str) for item in evidence
        ):
            raise ProviderError("Verifier response has invalid summary or evidence")
        return VerificationResult(
            passed=result["passed"],
            summary=summary[:2000],
            evidence=tuple(item[:500] for item in evidence[:20]),
        )
