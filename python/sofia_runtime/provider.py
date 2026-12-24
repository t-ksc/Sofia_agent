"""OpenAI-compatible model transport with bounded retries and typed failures."""
from __future__ import annotations

import asyncio
import json
import logging
import random
import uuid
from dataclasses import dataclass
from typing import Any, Awaitable, Callable

import httpx

from .usage import get_usage_attribution

logger = logging.getLogger(__name__)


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
    def __init__(self, config: ModelConfig, *, client: httpx.AsyncClient | None = None,
                 on_usage: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
                 on_budget_reserve: Callable[[dict[str, Any]], Awaitable[str | None]] | None = None,
                 on_budget_settle: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
                 on_budget_release: Callable[[dict[str, Any]], Awaitable[None]] | None = None) -> None:
        if not config.base_url.startswith(("https://", "http://")):
            raise ValueError("Provider base_url must be HTTP(S)")
        if not config.api_key or not config.model:
            raise ValueError("Provider API key and model are required")
        self.config = config
        self._client = client
        self.on_usage = on_usage
        self.on_budget_reserve = on_budget_reserve
        self.on_budget_settle = on_budget_settle
        self.on_budget_release = on_budget_release

    async def complete(self, messages: list[dict[str, str]], *,
                       temperature: float = 0.2, max_tokens: int = 4096) -> str:
        if not messages or any(m.get("role") not in {"system", "user", "assistant", "tool"} or
                               not isinstance(m.get("content"), str) for m in messages):
            raise ValueError("Messages must contain supported roles and string content")
        payload = {
            "model": self.config.model,
            "messages": messages,
            "temperature": max(0.0, min(float(temperature), 2.0)),
            "max_tokens": max(1, min(int(max_tokens), 32768)),
        }
        headers = {"Authorization": f"Bearer {self.config.api_key}",
                   "Content-Type": "application/json"}
        attribution = get_usage_attribution()
        owner_id = attribution.principal_id if attribution is not None else None
        reservation_id: str | None = None
        if self.on_budget_reserve is not None and owner_id:
            # Reserve a conservative prompt upper bound (UTF-8 bytes plus message
            # framing) and the configured completion cap. Actual provider tokens
            # settle the reservation and release unused capacity.
            prompt_upper_bound = sum(
                len(message["content"].encode("utf-8")) + 16 for message in messages
            )
            reservation_id = await self.on_budget_reserve({
                "principal_id": owner_id,
                "run_id": attribution.run_id,
                "agent_id": attribution.agent_id,
                "provider": self.config.name,
                "model": self.config.model,
                "reserved_tokens": payload["max_tokens"] + prompt_upper_bound,
                "reservation_id": str(uuid.uuid4()),
            })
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
                    if reservation_id is not None and self.on_budget_release is not None:
                        try:
                            await self.on_budget_release({
                                "principal_id": owner_id,
                                "reservation_id": reservation_id,
                            })
                        except Exception:
                            logger.exception("Could not release budget after definite provider rejection")
                    raise ProviderError(
                        f"Model provider rejected the request (HTTP {response.status_code})",
                        status_code=response.status_code,
                    )
                if len(response.content) > self.config.max_response_bytes:
                    raise ProviderError("Model provider response exceeded size limit")
                try:
                    data = json.loads(response.content, parse_float=str)
                except ValueError as exc:
                    raise ProviderError("Model provider returned an invalid chat-completion response") from exc
                if not isinstance(data, dict):
                    raise ProviderError("Model provider returned an invalid chat-completion response")
                # Capture billable usage even if the completion payload is malformed or empty.
                await self._report_usage(response, data, reservation_id=reservation_id)
                try:
                    content = data["choices"][0]["message"]["content"]
                except (KeyError, IndexError, TypeError) as exc:
                    raise ProviderError("Model provider returned an invalid chat-completion response") from exc
                if not isinstance(content, str) or not content.strip():
                    raise ProviderError("Model provider returned empty content")
                return content
            raise ProviderError("Model provider retries exhausted", retryable=True)
        finally:
            if own_client:
                await client.aclose()


    async def _report_usage(self, response: httpx.Response, data: dict[str, Any], *, reservation_id: str | None = None) -> None:
        """Persist provider-reported metadata without inferring missing values."""
        if self.on_usage is None and self.on_budget_settle is None:
            return
        attribution = get_usage_attribution()
        if attribution is None or not attribution.principal_id:
            return
        raw_usage = data.get("usage")
        raw_usage = raw_usage if isinstance(raw_usage, dict) else {}
        input_tokens = raw_usage.get("prompt_tokens", raw_usage.get("input_tokens"))
        output_tokens = raw_usage.get("completion_tokens", raw_usage.get("output_tokens"))
        total_tokens = raw_usage.get("total_tokens")
        for value in (input_tokens, output_tokens, total_tokens):
            if value is not None and (isinstance(value, bool) or not isinstance(value, int) or value < 0):
                logger.warning("Provider returned invalid token usage metadata; usage not recorded")
                return
        cost_amount = raw_usage.get("cost_amount", raw_usage.get("cost"))
        cost_currency = raw_usage.get("cost_currency", raw_usage.get("currency"))
        if cost_amount is not None and not isinstance(cost_amount, str):
            if isinstance(cost_amount, (int, float)) and not isinstance(cost_amount, bool):
                cost_amount = str(cost_amount)
            else:
                cost_amount = None
        if not isinstance(cost_currency, str):
            cost_currency = None
        if cost_amount is None or cost_currency is None:
            cost_amount = cost_currency = None
        request_id = response.headers.get("x-request-id") or data.get("id")
        if not isinstance(request_id, str) or not request_id.strip():
            request_id = None
        event = {
            "principal_id": attribution.principal_id,
            "run_id": attribution.run_id,
            "agent_id": attribution.agent_id,
            "provider": self.config.name,
            "model": data.get("model") if isinstance(data.get("model"), str) else self.config.model,
            "request_id": request_id,
            "idempotency_key": (
                f"{self.config.name}:{self.config.model}:{request_id}" if request_id
                else f"{self.config.name}:unidentified:{uuid.uuid4()}"
            ),
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "total_tokens": total_tokens,
            "cost_amount": cost_amount,
            "cost_currency": cost_currency,
        }
        if self.on_usage is not None:
            try:
                await self.on_usage(event)
            except Exception:
                # Accounting failures must not turn a successful paid provider response
                # into a retryable model failure. The run remains usable but unmetered.
                logger.exception("Could not persist provider usage observation")
        actual_tokens = total_tokens
        if actual_tokens is None and input_tokens is not None and output_tokens is not None:
            actual_tokens = input_tokens + output_tokens
        if reservation_id is not None and actual_tokens is not None and self.on_budget_settle is not None:
            try:
                await self.on_budget_settle({
                    "principal_id": attribution.principal_id,
                    "reservation_id": reservation_id,
                    "actual_tokens": actual_tokens,
                })
            except Exception:
                # Keep the reservation active if settlement is uncertain; this is
                # conservative and prevents silently returning consumed capacity.
                logger.exception("Could not settle provider token budget reservation")


class OpenAICompatiblePlanner:
    """Translate model JSON into a strictly validated Brain execution plan."""
    def __init__(self, provider: OpenAICompatibleProvider, *, system_prompt: str | None = None) -> None:
        self.provider = provider
        self.system_prompt = system_prompt or (
            "You are Sofia's planning engine. Return ONLY JSON with keys strategy, reason, steps. "
            "Each step has id, objective, tool, input, and optional dependencies. "
            "Use only tools listed by the runtime. Never claim a tool ran unless it is in the plan."
        )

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
