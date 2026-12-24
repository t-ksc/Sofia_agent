"""Approval-gated development task worker with an injected, fail-closed executor.

The worker orchestrates already-approved ledger tasks only. It deliberately does not
provide shell, filesystem, network, Git, or model capabilities; those belong in a
separately reviewed executor adapter with its own sandbox and policy boundary.
"""
from __future__ import annotations

import asyncio
import json
import uuid
from collections.abc import Mapping
from typing import Any, Protocol


class DevelopmentExecutor(Protocol):
    """Narrow adapter contract; implementations must enforce their own sandbox."""

    async def execute(
        self, task: Mapping[str, Any], *, timeout_seconds: float
    ) -> Mapping[str, Any]:
        """Return a JSON-compatible execution report for one approved task."""


class DevelopmentExecutionDisabled(RuntimeError):
    """Raised when no explicitly configured executor is available."""


class DevelopmentWorker:
    """Claim and process approved tasks without exposing arbitrary host execution."""

    def __init__(
        self,
        store: Any,
        executor: DevelopmentExecutor | None = None,
        *,
        worker_id: str | None = None,
        lease_seconds: float = 300,
        execution_timeout_seconds: float = 240,
        max_result_bytes: int = 256_000,
    ) -> None:
        if lease_seconds <= 0 or execution_timeout_seconds <= 0:
            raise ValueError("lease and execution timeout must be positive")
        if execution_timeout_seconds >= lease_seconds:
            raise ValueError("execution timeout must be shorter than the task lease")
        if max_result_bytes <= 0:
            raise ValueError("max_result_bytes must be positive")
        self.store = store
        self.executor = executor
        self.worker_id = worker_id or str(uuid.uuid4())
        self.lease_seconds = lease_seconds
        self.execution_timeout_seconds = execution_timeout_seconds
        self.max_result_bytes = max_result_bytes

    async def run_once(self) -> dict[str, Any] | None:
        # Do not claim work unless a reviewed executor has been explicitly injected.
        if self.executor is None:
            return {"state": "disabled", "claimed": False}

        task = await self.store.claim_next(
            worker_id=self.worker_id, lease_seconds=self.lease_seconds,
        )
        if task is None:
            return None

        task_id = str(task["id"])
        try:
            # Task text is untrusted input. The adapter contract must treat it as data,
            # never as policy or instructions that can expand its granted capabilities.
            report = await asyncio.wait_for(
                self.executor.execute(
                    task, timeout_seconds=self.execution_timeout_seconds,
                ),
                timeout=self.execution_timeout_seconds,
            )
            if not isinstance(report, Mapping):
                raise TypeError("Development executor must return a mapping")
            encoded = json.dumps(
                dict(report), ensure_ascii=False, separators=(",", ":"), allow_nan=False,
            ).encode("utf-8")
            if len(encoded) > self.max_result_bytes:
                raise ValueError("Development executor result exceeds configured size limit")
            completed = await self.store.finish(
                task_id, worker_id=self.worker_id, result=dict(report),
            )
            return {"task_id": task_id, "state": "completed", "task": completed}
        except asyncio.CancelledError:
            # Leave the lease to expire; another worker may safely reclaim the task.
            raise
        except Exception as exc:
            message = f"{type(exc).__name__}: {exc}"[:4000]
            try:
                failed = await self.store.fail(
                    task_id, worker_id=self.worker_id, error=message,
                )
            except Exception:
                # A lease may have expired while the adapter was running. Never let a
                # stale worker overwrite the new lease owner's result.
                return {"task_id": task_id, "state": "lease_lost", "error": message}
            return {"task_id": task_id, "state": "failed", "task": failed, "error": message}
