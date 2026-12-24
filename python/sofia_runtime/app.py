"""Authenticated FastAPI composition for the additive Sofia Python runtime."""
from __future__ import annotations

import asyncio
import hmac
from dataclasses import asdict
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from .brain import PlanVerifier
from .config import Settings
from .events import SQLiteRunEventStore
from .jobs import SQLiteJobStore
from .model import create_brain
from .tools import RegistryToolGateway
from .worker import BrainJobWorker


class RunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task: str = Field(min_length=1, max_length=20_000)


def create_app(
    settings: Settings | None = None,
    *,
    gateway: RegistryToolGateway | None = None,
    brain: Any | None = None,
    verifier: PlanVerifier | None = None,
    event_store: SQLiteRunEventStore | None = None,
    job_store: SQLiteJobStore | None = None,
) -> FastAPI:
    """Build an API with opt-in durable job execution and owner-scoped progress."""
    runtime_settings = settings or Settings()
    composed_brain = brain
    if composed_brain is None and gateway is not None and runtime_settings.model_is_configured:
        composed_brain = create_brain(runtime_settings, gateway, verifier=verifier)

    application = FastAPI(title="Sofia Agent", version="0.5.0")
    application.state.settings = runtime_settings
    application.state.gateway = gateway
    application.state.brain = composed_brain
    application.state.event_store = event_store
    application.state.job_store = job_store
    worker: BrainJobWorker | None = None
    worker_task: asyncio.Task[None] | None = None

    if event_store is not None and composed_brain is not None and hasattr(composed_brain, "on_event"):
        previous_callback = composed_brain.on_event

        async def persist_brain_event(event: dict[str, Any]) -> None:
            principal = runtime_settings.api_principal_id
            run_id = str(event.get("run_id", ""))
            if principal and run_id:
                await event_store.append(run_id, principal_id=principal, event=event)
            if previous_callback is not None:
                await previous_callback(event)

        composed_brain.on_event = persist_brain_event

    def authenticate(authorization: str | None) -> str:
        expected = runtime_settings.api_bearer_token.get_secret_value()
        if not expected:
            raise HTTPException(status_code=503, detail="API execution is not configured")
        scheme, _, supplied = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not supplied or not hmac.compare_digest(supplied, expected):
            raise HTTPException(status_code=401, detail="Unauthorized",
                                headers={"WWW-Authenticate": "Bearer"})
        principal = runtime_settings.api_principal_id
        if not principal:
            raise HTTPException(status_code=503, detail="API principal is not configured")
        return principal

    @application.on_event("startup")
    async def start_worker() -> None:
        nonlocal worker, worker_task
        if job_store is not None and composed_brain is not None and gateway is not None:
            worker = BrainJobWorker(job_store, composed_brain)
            worker_task = asyncio.create_task(worker.serve(), name="sofia-brain-job-worker")

    @application.on_event("shutdown")
    async def stop_worker() -> None:
        if worker is not None:
            worker.stop()
        if worker_task is not None:
            try:
                await asyncio.wait_for(worker_task, timeout=5)
            except TimeoutError:
                worker_task.cancel()
                await asyncio.gather(worker_task, return_exceptions=True)

    @application.get("/health", tags=["system"])
    async def health() -> dict[str, str]:
        return {"status": "ok", "runtime": "python", "migration": "in-progress"}

    @application.get("/ready", tags=["system"])
    async def readiness() -> dict[str, Any]:
        missing = []
        if not runtime_settings.api_bearer_token.get_secret_value():
            missing.append("SOFIA_API_BEARER_TOKEN")
        if not runtime_settings.model_is_configured and composed_brain is None:
            missing.append("model_provider")
        if gateway is None:
            missing.append("tool_gateway")
        if composed_brain is None:
            missing.append("brain")
        if event_store is None:
            missing.append("run_event_store")
        if job_store is None:
            missing.append("durable_job_store")
        return {"ready": not missing, "runtime": "python", "missing": missing}

    @application.post("/v1/runs", tags=["agent"])
    async def run_task(
        request: RunRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = authenticate(authorization)
        if gateway is None or composed_brain is None:
            raise HTTPException(status_code=503, detail="Brain and Tool Gateway are not ready")
        result = await composed_brain.run(request.task, principal_id=principal)
        return asdict(result)

    @application.post("/v1/jobs", status_code=202, tags=["agent"])
    async def submit_job(
        request: RunRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = authenticate(authorization)
        if gateway is None or composed_brain is None or job_store is None:
            raise HTTPException(status_code=503, detail="Durable Brain worker is not configured")
        job = await job_store.submit(request.task, principal_id=principal)
        return {"run_id": job["id"], "status": job["status"], "created_at": job["created_at"]}

    @application.get("/v1/jobs", tags=["agent"])
    async def list_jobs(
        authorization: str | None = Header(default=None),
        limit: int = Query(default=50, ge=1, le=200),
    ) -> dict[str, Any]:
        principal = authenticate(authorization)
        if job_store is None:
            raise HTTPException(status_code=503, detail="Durable job store is not configured")
        jobs = await job_store.list(principal_id=principal, limit=limit)
        return {
            "jobs": [
                {
                    "id": job["id"],
                    "status": job["status"],
                    "created_at": job["created_at"],
                    "updated_at": job["updated_at"],
                    "cancel_requested": job.get("cancel_requested_at") is not None,
                }
                for job in jobs
            ]
        }

    @application.get("/v1/jobs/{run_id}", tags=["agent"])
    async def get_job(
        run_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = authenticate(authorization)
        if job_store is None:
            raise HTTPException(status_code=503, detail="Durable job store is not configured")
        try:
            job = await job_store.get(run_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Run not found") from None
        if job["principal_id"] != principal:
            raise HTTPException(status_code=404, detail="Run not found")
        return {
            key: job[key] for key in (
                "id", "status", "created_at", "updated_at", "result", "error",
            )
        } | {"cancel_requested": job.get("cancel_requested_at") is not None}

    @application.post("/v1/jobs/{run_id}/cancel", tags=["agent"])
    async def cancel_job(
        run_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal = authenticate(authorization)
        if job_store is None:
            raise HTTPException(status_code=503, detail="Durable job store is not configured")
        cancelled = await job_store.cancel(run_id, principal_id=principal)
        if not cancelled:
            try:
                job = await job_store.get(run_id)
            except KeyError:
                raise HTTPException(status_code=404, detail="Run not found") from None
            if job["principal_id"] != principal:
                raise HTTPException(status_code=404, detail="Run not found")
            return {
                "run_id": run_id,
                "status": job["status"],
                "cancelled": job["status"] == "cancelled",
                "cancel_requested": job.get("cancel_requested_at") is not None,
            }
        job = await job_store.get(run_id)
        return {
            "run_id": run_id,
            "status": job["status"],
            "cancelled": job["status"] == "cancelled",
            "cancel_requested": job.get("cancel_requested_at") is not None,
        }

    @application.get("/v1/runs/{run_id}/events", tags=["agent"])
    async def run_events(
        run_id: str,
        authorization: str | None = Header(default=None),
        after: int = Query(default=0, ge=0),
        limit: int = Query(default=100, ge=1, le=200),
    ) -> dict[str, Any]:
        principal = authenticate(authorization)
        if event_store is None or job_store is None:
            raise HTTPException(status_code=503, detail="Run history is not configured")
        try:
            job = await job_store.get(run_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Run not found") from None
        if job["principal_id"] != principal:
            raise HTTPException(status_code=404, detail="Run not found")
        events = await event_store.list(run_id, principal_id=principal, after=after, limit=limit)
        return {
            "run_id": run_id,
            "events": events,
            "next_cursor": events[-1]["sequence"] if events else after,
        }

    return application


app = create_app()
