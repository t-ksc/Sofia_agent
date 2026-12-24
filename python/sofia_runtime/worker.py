"""Durable worker that bridges SQLite jobs to the Sofia Brain."""
from __future__ import annotations

import asyncio
import logging
import uuid
from dataclasses import asdict
from typing import Any

from .jobs import SQLiteJobStore
from .capabilities import CapabilityPolicy
from .capability_registry import SQLiteCapabilityRegistry
from .agent_directory import SQLiteAgentDirectory
from .resource_pool import ResourceVector

logger = logging.getLogger(__name__)


class DurableWorker:
    """Execute one claimed job and maintain its lease until completion.

    Cancellation is cooperative: the worker signals the Brain and waits for it
    to return before finalizing the durable job record.
    """

    def __init__(
        self,
        store: SQLiteJobStore,
        brain: Any,
        *,
        worker_id: str | None = None,
        lease_seconds: float = 30,
        heartbeat_interval: float | None = None,
        capability_registry: SQLiteCapabilityRegistry | None = None,
        owner_principal_id: str | None = None,
        owner_capability_policy: CapabilityPolicy | None = None,
        agent_directory: SQLiteAgentDirectory | None = None,
        worker_labels: tuple[str, ...] = (),
        worker_capacity: ResourceVector | None = None,
        resource_pool_id: str | None = None,
    ) -> None:
        if lease_seconds <= 0:
            raise ValueError("lease_seconds must be positive")
        interval = heartbeat_interval if heartbeat_interval is not None else lease_seconds / 3
        if interval <= 0 or interval >= lease_seconds:
            raise ValueError("heartbeat_interval must be positive and shorter than lease_seconds")
        self.store = store
        self.brain = brain
        self.worker_id = worker_id or str(uuid.uuid4())
        self.lease_seconds = lease_seconds
        self.heartbeat_interval = interval
        self.agent_directory = agent_directory
        if not isinstance(worker_labels, tuple) or len(worker_labels) > 32 or any(
            not isinstance(label, str) or not label.strip() or len(label) > 64
            for label in worker_labels
        ):
            raise ValueError("worker_labels must be a tuple of up to 32 non-empty labels")
        self.worker_labels = tuple(sorted(set(worker_labels)))
        if worker_capacity is not None and not isinstance(worker_capacity, ResourceVector):
            raise ValueError("worker_capacity must be a ResourceVector")
        self.worker_capacity = worker_capacity or ResourceVector()
        self.resource_pool_id = resource_pool_id or self.worker_id
        if not isinstance(self.resource_pool_id, str) or not self.resource_pool_id.strip():
            raise ValueError("resource_pool_id must be a non-empty string")
        capability_configured = any((
            capability_registry is not None,
            owner_principal_id is not None,
            owner_capability_policy is not None,
        ))
        if capability_configured:
            if capability_registry is None or not owner_principal_id or owner_capability_policy is None:
                raise ValueError(
                    "capability_registry, owner_principal_id, and owner_capability_policy "
                    "must be provided together"
                )
            gateway = getattr(brain, "gateway", None)
            if gateway is None:
                raise ValueError("Brain must expose its Tool Gateway for live capability binding")
            capability_registry.attach_policy_provider(
                gateway,
                owner_principal_id=owner_principal_id,
                base_policy=owner_capability_policy,
            )

    async def run_once(self) -> dict[str, Any] | None:
        job = await self.store.claim_next(
            worker_id=self.worker_id, lease_seconds=self.lease_seconds,
            worker_labels=self.worker_labels,
            worker_capacity=self.worker_capacity,
            resource_pool_id=self.resource_pool_id,
        )
        if job is None:
            return None

        execution_principal = job.get("execution_principal_id") or job.get("principal_id")
        job_owner = job.get("principal_id") or ""
        is_agent_job = execution_principal != job_owner
        cancelled = asyncio.Event()
        lease_lost = asyncio.Event()
        stop_monitor = asyncio.Event()

        async def monitor() -> None:
            while not stop_monitor.is_set():
                try:
                    await asyncio.wait_for(stop_monitor.wait(), timeout=self.heartbeat_interval)
                    return
                except TimeoutError:
                    pass
                if await self.store.is_cancel_requested(job["id"], worker_id=self.worker_id):
                    cancelled.set()
                    return
                if not await self.store.heartbeat(
                    job["id"], worker_id=self.worker_id, lease_seconds=self.lease_seconds,
                ):
                    lease_lost.set()
                    cancelled.set()
                    return
                if (
                    is_agent_job
                    and self.agent_directory is not None
                    and not await self.agent_directory.heartbeat(
                        owner_principal_id=job_owner,
                        agent_id=execution_principal or "",
                    )
                ):
                    logger.warning("Agent identity became inactive during job %s", job["id"])
                    cancelled.set()
                    return

        monitor_task = asyncio.create_task(monitor())
        try:
            if (
                self.agent_directory is not None
                and is_agent_job
                and not await self.agent_directory.is_active(
                    owner_principal_id=job_owner,
                    agent_id=execution_principal or "",
                )
            ):
                finished = await self.store.finish(
                    job["id"], worker_id=self.worker_id,
                    error="Agent identity is missing, paused, or revoked; execution denied.",
                )
                return {"job_id": job["id"], "state": "failed" if finished else "lease_lost"}
            if is_agent_job and self.agent_directory is not None:
                if not await self.agent_directory.heartbeat(
                    owner_principal_id=job_owner, agent_id=execution_principal or "",
                ):
                    finished = await self.store.finish(
                        job["id"], worker_id=self.worker_id,
                        error="Agent identity became inactive before execution; execution denied.",
                    )
                    return {"job_id": job["id"], "state": "failed" if finished else "lease_lost"}
            brain_call = self.brain.run(
                job["task"],
                # Durable job ownership remains the authenticated owner so
                # owner-scoped list/cancel semantics are preserved. Agent
                # identity is carried separately and is the Brain's authority.
                principal_id=execution_principal,
                capability_scope=job.get("capability_scope", "default"),
                run_id=job["id"],
                cancelled=cancelled,
            )
            timeout_seconds = job.get("timeout_seconds")
            if timeout_seconds is None:
                result = await brain_call
            else:
                result = await asyncio.wait_for(brain_call, timeout=timeout_seconds)
            serialized = asdict(result) if hasattr(result, "__dataclass_fields__") else result
            error = None
            if lease_lost.is_set():
                logger.warning("Worker lost lease for job %s; refusing stale completion", job["id"])
                return {"job_id": job["id"], "state": "lease_lost", "result": serialized}
            if getattr(result, "completed", None) is False:
                error = getattr(result, "summary", "Brain execution did not complete")
            finished = await self.store.finish(
                job["id"], worker_id=self.worker_id, result=serialized, error=error,
                retryable=error is not None,
            )
            if not finished:
                state = "lease_lost"
            else:
                final_record = await self.store.get(job["id"])
                state = "retry_scheduled" if final_record["status"] == "queued" else "finished"
            return {
                "job_id": job["id"],
                "state": state,
                "result": serialized,
            }
        except asyncio.CancelledError:
            cancelled.set()
            raise
        except Exception as exc:
            if lease_lost.is_set():
                return {"job_id": job["id"], "state": "lease_lost", "error": str(exc)}
            finished = await self.store.finish(
                job["id"], worker_id=self.worker_id, error=f"{type(exc).__name__}: {exc}",
                retryable=True,
            )
            if not finished:
                state = "lease_lost"
            else:
                final_record = await self.store.get(job["id"])
                state = "retry_scheduled" if final_record["status"] == "queued" else "failed"
            return {
                "job_id": job["id"],
                "state": state,
                "error": str(exc),
            }
        finally:
            stop_monitor.set()
            monitor_task.cancel()
            await asyncio.gather(monitor_task, return_exceptions=True)

    async def serve(self, *, poll_interval: float = 1.0, stop: asyncio.Event | None = None) -> None:
        """Continuously poll for work until the supplied stop event is set."""
        if poll_interval <= 0:
            raise ValueError("poll_interval must be positive")
        stopping = stop or asyncio.Event()
        while not stopping.is_set():
            outcome = await self.run_once()
            if outcome is None:
                try:
                    await asyncio.wait_for(stopping.wait(), timeout=poll_interval)
                except TimeoutError:
                    continue
