"""Single-process async worker for durable SQLite-backed Brain jobs."""
from __future__ import annotations

import asyncio
import uuid
from dataclasses import asdict
from typing import Any


class BrainJobWorker:
    def __init__(self, jobs: Any, brain: Any, *, worker_id: str | None = None,
                 lease_seconds: float = 60, poll_seconds: float = 0.5) -> None:
        if lease_seconds < 3 or poll_seconds <= 0:
            raise ValueError("lease_seconds must be >= 3 and poll_seconds must be positive")
        self.jobs, self.brain = jobs, brain
        self.worker_id = worker_id or f"sofia-worker-{uuid.uuid4()}"
        self.lease_seconds, self.poll_seconds = lease_seconds, poll_seconds
        self._stop = asyncio.Event()

    async def run_once(self) -> bool:
        job = await self.jobs.claim_next(
            worker_id=self.worker_id, lease_seconds=self.lease_seconds,
        )
        if job is None:
            return False

        cancelled = asyncio.Event()
        heartbeat_stop = asyncio.Event()

        async def heartbeat() -> None:
            while not heartbeat_stop.is_set():
                try:
                    await asyncio.wait_for(heartbeat_stop.wait(), timeout=self.lease_seconds / 3)
                except TimeoutError:
                    renewed = await self.jobs.heartbeat(
                        job["id"], worker_id=self.worker_id,
                        lease_seconds=self.lease_seconds,
                    )
                    if not renewed:
                        cancelled.set()
                        return

        async def watch_cancellation() -> None:
            while not heartbeat_stop.is_set():
                if await self.jobs.is_cancel_requested(job["id"], worker_id=self.worker_id):
                    cancelled.set()
                    return
                try:
                    await asyncio.wait_for(heartbeat_stop.wait(), timeout=0.25)
                except TimeoutError:
                    continue

        heartbeat_task = asyncio.create_task(heartbeat())
        cancellation_task = asyncio.create_task(watch_cancellation())
        try:
            result = await self.brain.run(
                job["task"], principal_id=job["principal_id"],
                run_id=job["id"], cancelled=cancelled,
            )
            completed = await self.jobs.finish(
                job["id"], worker_id=self.worker_id, result=asdict(result),
                error=None if result.completed else result.summary,
            )
            return completed
        except Exception as exc:
            await self.jobs.finish(
                job["id"], worker_id=self.worker_id,
                error=f"Worker execution failed: {type(exc).__name__}",
            )
            return False
        finally:
            heartbeat_stop.set()
            await asyncio.gather(heartbeat_task, cancellation_task, return_exceptions=True)

    async def serve(self) -> None:
        while not self._stop.is_set():
            worked = await self.run_once()
            if not worked:
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=self.poll_seconds)
                except TimeoutError:
                    pass

    def stop(self) -> None:
        self._stop.set()
