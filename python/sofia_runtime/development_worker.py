"""Approval-gated worker loop for Sofia development tasks.

The worker is intentionally adapter-driven: it cannot execute shell commands or edit
repository files unless an explicitly injected handler provides that capability.
"""
from __future__ import annotations

import asyncio
import logging
import re
import uuid
from collections.abc import Awaitable, Callable
from typing import Any

from .development import DevelopmentTaskError, DevelopmentTaskStore

logger = logging.getLogger(__name__)

DevelopmentTaskHandler = Callable[
    [dict[str, Any], asyncio.Event],
    Awaitable[dict[str, Any]],
]

_SECRET_VALUE = re.compile(
    r"(?i)\b(api[_-]?key|access[_-]?token|token|secret|password|passwd|authorization)"
    r"\b\s*[:=]\s*([^\s,;]+)"
)


class DevelopmentWorker:
    """Claim only approved tasks and run them through an injected async handler.

    The handler receives a cooperative cancellation event and must make external
    side effects idempotent using the task ID or its idempotency key. Lease loss
    cancels the handler and prevents the old worker from finalizing the task.
    """

    def __init__(
        self,
        store: DevelopmentTaskStore,
        handler: DevelopmentTaskHandler,
        *,
        worker_id: str | None = None,
        lease_seconds: float = 90,
        heartbeat_interval: float | None = None,
        poll_interval: float = 1,
    ) -> None:
        interval = heartbeat_interval if heartbeat_interval is not None else lease_seconds / 3
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        if interval <= 0 or interval >= lease_seconds:
            raise ValueError("heartbeat_interval must be positive and shorter than lease_seconds")
        if poll_interval <= 0:
            raise ValueError("poll_interval must be positive")
        self.store = store
        self.handler = handler
        self.worker_id = worker_id or str(uuid.uuid4())
        self.lease_seconds = lease_seconds
        self.heartbeat_interval = interval
        self.poll_interval = poll_interval

    async def run_once(self, *, stop: asyncio.Event | None = None) -> dict[str, Any] | None:
        task = await self.store.claim_next(
            worker_id=self.worker_id,
            lease_seconds=self.lease_seconds,
        )
        if task is None:
            return None

        task_id = str(task["id"])
        cancelled = asyncio.Event()
        lease_lost = asyncio.Event()
        stop_monitor = asyncio.Event()

        async def monitor_lease() -> None:
            while not stop_monitor.is_set():
                try:
                    await asyncio.wait_for(
                        stop_monitor.wait(),
                        timeout=self.heartbeat_interval,
                    )
                    return
                except TimeoutError:
                    pass
                if stop is not None and stop.is_set():
                    cancelled.set()
                    return
                renewed = await self.store.heartbeat(
                    task_id,
                    worker_id=self.worker_id,
                    lease_seconds=self.lease_seconds,
                )
                if not renewed:
                    lease_lost.set()
                    cancelled.set()
                    return

        monitor_task = asyncio.create_task(monitor_lease())
        try:
            result = await self.handler(task, cancelled)
            if lease_lost.is_set():
                return {"id": task_id, "status": "lease_lost"}
            if cancelled.is_set():
                # Leave the lease to expire; another worker can safely recover it.
                return {"id": task_id, "status": "cancelled"}
            if not isinstance(result, dict):
                raise TypeError("development task handler must return a dictionary")
            return await self.store.finish(
                task_id,
                worker_id=self.worker_id,
                result=result,
            )
        except asyncio.CancelledError:
            cancelled.set()
            raise
        except Exception as exc:
            if lease_lost.is_set():
                return {"id": task_id, "status": "lease_lost"}
            safe_error = _SECRET_VALUE.sub(r"\1=[REDACTED]", str(exc))[:3_500]
            try:
                return await self.store.fail(
                    task_id,
                    worker_id=self.worker_id,
                    error=f"{type(exc).__name__}: {safe_error}",
                )
            except DevelopmentTaskError:
                logger.warning(
                    "Development task %s could not be marked failed because its lease was lost",
                    task_id,
                )
                return {"id": task_id, "status": "lease_lost"}
        finally:
            stop_monitor.set()
            await asyncio.gather(monitor_task, return_exceptions=True)

    async def serve(self, *, stop: asyncio.Event) -> None:
        """Poll continuously until shutdown; in-flight handlers receive cancellation."""
        while not stop.is_set():
            result = await self.run_once(stop=stop)
            if result is None:
                try:
                    await asyncio.wait_for(stop.wait(), timeout=self.poll_interval)
                except TimeoutError:
                    continue
