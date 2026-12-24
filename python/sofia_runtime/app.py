"""Authenticated FastAPI composition for the additive Sofia Python runtime."""
from __future__ import annotations

import asyncio
import hmac
from dataclasses import asdict
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .army import (
    ArmyConflictError, ArmyDefinition, ArmyNotFoundError, SQLiteArmyStore,
    build_execution_plan,
)
from .audit import SQLiteHMACAuditSink
from .approvals import SQLiteApprovalStore
from .audit import SQLiteHMACAuditSink
from .brain import PlanVerifier
from .config import Settings
from .events import SQLiteRunEventStore
from .jobs import IdempotencyConflictError, SQLiteJobStore
from .model import create_brain
from .runtime import compose_project_gateway
from .security import ExecutionPolicy, load_policy_from_env
from .tools import ApprovalHandler, AuditSink, RegistryToolGateway
from .worker import DurableWorker


class RunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task: str = Field(min_length=1, max_length=20_000)


class ArmyUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1)
    definition: ArmyDefinition


class ApprovalDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    approve: bool


class ArmyExecuteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task: str = Field(min_length=1, max_length=20_000)
    idempotency_key: str | None = Field(default=None, min_length=1, max_length=128)

    @field_validator("idempotency_key")
    @classmethod
    def normalize_idempotency_key(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise ValueError("idempotency_key must not be blank")
        return normalized


class JobSubmitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task: str = Field(min_length=1, max_length=20_000)
    idempotency_key: str | None = Field(default=None, min_length=1, max_length=128)

    @field_validator("idempotency_key")
    @classmethod
    def normalize_idempotency_key(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise ValueError("idempotency_key must not be blank")
        return normalized


class JobReconciliationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    confirmed_no_side_effect: bool
    reconciliation_note: str = Field(min_length=12, max_length=2000)

    @field_validator("reconciliation_note")
    @classmethod
    def normalize_reconciliation_note(cls, value: str) -> str:
        normalized = value.strip()
        if len(normalized) < 12:
            raise ValueError("reconciliation_note must contain at least 12 non-whitespace characters")
        return normalized


def create_app(
    settings: Settings | None = None,
    *,
    gateway: RegistryToolGateway | None = None,
    brain: Any | None = None,
    verifier: PlanVerifier | None = None,
    job_store: SQLiteJobStore | None = None,
    worker: Any | None = None,
    worker_poll_interval: float = 1.0,
    event_store: SQLiteRunEventStore | None = None,
    army_store: SQLiteArmyStore | None = None,
    tool_policy: ExecutionPolicy | None = None,
    tool_approval: ApprovalHandler | None = None,
    tool_audit: AuditSink | None = None,
) -> FastAPI:
    """Build the authenticated API and durable owner-scoped job queue."""
    runtime_settings = settings or Settings()
    run_events = event_store
    armies = army_store
    project_runtime = None
    persistent_audit = None
    persistent_approvals = None
    if gateway is None and runtime_settings.tool_root.strip():
        if tool_audit is None and runtime_settings.audit_secret.get_secret_value():
            persistent_audit = SQLiteHMACAuditSink(
                str(Path(runtime_settings.state_dir) / "security-audit.sqlite3"),
                runtime_settings.audit_secret.get_secret_value(),
            )
            tool_audit = persistent_audit
        if runtime_settings.environment.lower() == "production" and tool_audit is None:
            raise ValueError("Production project tools require SOFIA_AUDIT_SECRET or an injected audit sink")
        if tool_approval is None:
            persistent_approvals = SQLiteApprovalStore(
                str(Path(runtime_settings.state_dir) / "tool-approvals.sqlite3"),
                ttl_seconds=55,
            )
            tool_approval = persistent_approvals
        project_runtime, gateway = compose_project_gateway(
            runtime_settings.tool_root,
            policy=tool_policy or load_policy_from_env(),
            approval=tool_approval,
            audit=tool_audit,
        )

    def get_army_store() -> SQLiteArmyStore:
        nonlocal armies
        if armies is None:
            armies = SQLiteArmyStore(str(Path(runtime_settings.state_dir) / "armies.sqlite3"))
            application.state.army_store = armies
        return armies

    def get_event_store() -> SQLiteRunEventStore:
        nonlocal run_events
        if run_events is None:
            run_events = SQLiteRunEventStore(
                str(Path(runtime_settings.state_dir) / "run-events.sqlite3")
            )
            application.state.run_events = run_events
        return run_events

    async def persist_brain_event(event: dict[str, Any]) -> None:
        run_id = event.get("run_id")
        if not isinstance(run_id, str) or not run_id:
            raise ValueError("Brain event is missing its run_id")
        await get_event_store().append(
            run_id, principal_id=runtime_settings.api_principal_id, event=event,
        )

    composed_brain = brain
    if composed_brain is None and gateway is not None and runtime_settings.model_is_configured:
        composed_brain = create_brain(
            runtime_settings, gateway, verifier=verifier, on_event=persist_brain_event,
        )
    def attach_event_observer(target_brain: Any | None) -> None:
        if target_brain is None or getattr(target_brain, "_sofia_event_store_attached", False):
            return
        previous_observer = getattr(target_brain, "on_event", None)

        async def combined_observer(event: dict[str, Any]) -> None:
            if previous_observer is not None:
                await previous_observer(event)
            await persist_brain_event(event)

        if hasattr(target_brain, "on_event"):
            target_brain.on_event = combined_observer
            target_brain._sofia_event_store_attached = True

    if composed_brain is not None:
        if getattr(composed_brain, "on_event", None) is persist_brain_event:
            # Model-composed Brain already receives the callback at construction.
            composed_brain._sofia_event_store_attached = True
        else:
            attach_event_observer(composed_brain)
    if worker is not None and getattr(worker, "brain", None) is not composed_brain:
        attach_event_observer(worker.brain)

    if worker_poll_interval <= 0:
        raise ValueError("worker_poll_interval must be positive")
    if runtime_settings.worker_enabled and runtime_settings.worker_poll_interval <= 0:
        raise ValueError("SOFIA_WORKER_POLL_INTERVAL must be positive")
    store = job_store or (worker.store if worker is not None else None)
    active_worker = worker
    if active_worker is None and runtime_settings.worker_enabled:
        if composed_brain is not None and gateway is not None:
            store = store or SQLiteJobStore(
                str(Path(runtime_settings.state_dir) / "jobs.sqlite3")
            )
            active_worker = DurableWorker(
                store, composed_brain,
                lease_seconds=runtime_settings.worker_lease_seconds,
                army_store=get_army_store(),
            )
    if active_worker is not None and active_worker.store is not store:
        raise ValueError("API and DurableWorker must share the same SQLiteJobStore instance")
    if active_worker is not None and getattr(active_worker, "army_store", None) is None:
        active_worker.army_store = get_army_store()
    application = FastAPI(title="Sofia Agent", version="0.5.0")
    application.state.settings = runtime_settings
    application.state.gateway = gateway
    application.state.project_runtime = project_runtime
    application.state.security_audit = persistent_audit
    application.state.tool_approvals = persistent_approvals
    application.state.brain = composed_brain
    application.state.job_store = store
    application.state.worker = active_worker
    application.state.run_events = run_events
    worker_stop = asyncio.Event()
    worker_task: asyncio.Task | None = None

    @application.on_event("startup")
    async def start_durable_worker() -> None:
        nonlocal worker_task
        if active_worker is not None:
            worker_stop.clear()
            worker_task = asyncio.create_task(
                active_worker.serve(poll_interval=runtime_settings.worker_poll_interval if runtime_settings.worker_enabled else worker_poll_interval, stop=worker_stop),
                name="sofia-durable-worker",
            )

    @application.on_event("shutdown")
    async def stop_durable_worker() -> None:
        nonlocal worker_task
        if worker_task is None:
            return
        worker_stop.set()
        try:
            await asyncio.wait_for(worker_task, timeout=10.0)
        except TimeoutError:
            worker_task.cancel()
            await asyncio.gather(worker_task, return_exceptions=True)
        finally:
            worker_task = None

    def get_store() -> SQLiteJobStore:
        nonlocal store
        if store is None:
            store = SQLiteJobStore(str(Path(runtime_settings.state_dir) / "jobs.sqlite3"))
            application.state.job_store = store
        return store

    def authenticated_principal(authorization: str | None) -> str:
        expected = runtime_settings.api_bearer_token.get_secret_value()
        if not expected:
            raise HTTPException(status_code=503, detail="API execution is not configured")
        scheme, _, supplied = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not supplied or not hmac.compare_digest(supplied, expected):
            raise HTTPException(
                status_code=401,
                detail="Unauthorized",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return runtime_settings.api_principal_id

    async def owned_job(job_id: str, principal_id: str) -> dict[str, Any]:
        try:
            return await get_store().get_owned(job_id, principal_id=principal_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Job not found") from None

    @application.get("/health", tags=["system"])
    async def health() -> dict[str, str]:
        """Liveness probe; does not imply that execution dependencies are ready."""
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
        if runtime_settings.worker_enabled and active_worker is None:
            missing.append("durable_worker_requires_brain_and_tool_gateway")
        if composed_brain is None:
            missing.append("brain")
        return {"ready": not missing, "runtime": "python", "missing": missing}

    @application.post("/v1/runs", tags=["agent"])
    async def run_task(
        request: RunRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        if gateway is None or composed_brain is None:
            raise HTTPException(status_code=503, detail="Brain and Tool Gateway are not ready")
        result = await composed_brain.run(request.task, principal_id=principal_id)
        return asdict(result)

    @application.get("/v1/runs/{run_id}/events", tags=["agent"])
    async def list_run_events(
        run_id: str,
        authorization: str | None = Header(default=None),
        after: int = Query(default=0, ge=0),
        limit: int = Query(default=100, ge=1, le=200),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        events = await get_event_store().list(
            run_id, principal_id=principal_id, after=after, limit=limit,
        )
        return {"run_id": run_id, "events": events}


    @application.get("/v1/armies", tags=["armies"])
    async def list_armies(
        authorization: str | None = Header(default=None),
        limit: int = Query(default=100, ge=1, le=200),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        rows = await get_army_store().list(principal_id, limit=limit)
        return {
            "armies": [
                {
                    "id": row["id"], "version": row["version"],
                    "created_at": row["created_at"], "updated_at": row["updated_at"],
                    "definition": row["definition"].model_dump(mode="json"),
                }
                for row in rows
            ]
        }

    @application.post("/v1/armies", status_code=201, tags=["armies"])
    async def create_army(
        definition: ArmyDefinition,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        try:
            row = await get_army_store().create(principal_id, definition)
        except ArmyConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return {
            "id": row["id"], "version": row["version"],
            "created_at": row["created_at"], "updated_at": row["updated_at"],
            "definition": row["definition"].model_dump(mode="json"),
        }

    @application.get("/v1/armies/{army_id}", tags=["armies"])
    async def get_army(
        army_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        try:
            row = await get_army_store().get(principal_id, army_id)
        except ArmyNotFoundError:
            raise HTTPException(status_code=404, detail="Army not found") from None
        return {
            "id": row["id"], "version": row["version"],
            "created_at": row["created_at"], "updated_at": row["updated_at"],
            "definition": row["definition"].model_dump(mode="json"),
        }

    @application.put("/v1/armies/{army_id}", tags=["armies"])
    async def update_army(
        army_id: str,
        body: "ArmyUpdateRequest",
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        try:
            row = await get_army_store().update(
                principal_id, army_id, expected_version=body.expected_version,
                definition=body.definition,
            )
        except ArmyNotFoundError:
            raise HTTPException(status_code=404, detail="Army not found") from None
        except ArmyConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return {
            "id": row["id"], "version": row["version"],
            "created_at": row["created_at"], "updated_at": row["updated_at"],
            "definition": row["definition"].model_dump(mode="json"),
        }

    @application.delete("/v1/armies/{army_id}", tags=["armies"])
    async def archive_army(
        army_id: str,
        expected_version: int = Query(ge=1),
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        try:
            await get_army_store().archive(
                principal_id, army_id, expected_version=expected_version,
            )
        except ArmyNotFoundError:
            raise HTTPException(status_code=404, detail="Army not found") from None
        except ArmyConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return {"id": army_id, "archived": True}

    @application.post("/v1/armies/{army_id}/execute", status_code=202, tags=["armies"])
    async def execute_army(
        army_id: str,
        request: ArmyExecuteRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Queue an owner-scoped army run for the configured DurableWorker."""
        principal_id = authenticated_principal(authorization)
        if active_worker is None or getattr(active_worker, "army_store", None) is None:
            raise HTTPException(status_code=503, detail="Durable Army execution is not configured")
        try:
            army_record = await get_army_store().get(principal_id, army_id)
        except ArmyNotFoundError:
            raise HTTPException(status_code=404, detail="Army not found") from None
        definitions: dict[str, ArmyDefinition] = {}
        pending = [army_id]
        try:
            while pending:
                current = pending.pop()
                if current in definitions:
                    continue
                record = army_record if current == army_id else await get_army_store().get(principal_id, current)
                definitions[current] = record["definition"]
                pending.extend(child for child in record["definition"].child_army_ids if child not in definitions)
            plan = build_execution_plan(
                army_id, definitions, max_agents=4096, max_budget_units=100_000_000,
            )
        except ArmyNotFoundError:
            raise HTTPException(status_code=404, detail="Army graph contains an unavailable child Army") from None
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        try:
            return await get_store().submit(
                request.task, principal_id=principal_id,
                payload={
                    "kind": "army_execution", "army_id": army_id,
                    "scheduler_max_concurrency": plan["max_concurrency"],
                    "scheduler_budget_units": plan["budget_units"],
                    "scheduler_army_limits": plan["army_limits"],
                    "army_definition_version": army_record["version"],
                },
                idempotency_key=request.idempotency_key,
            )
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @application.post("/v1/jobs", status_code=202, tags=["jobs"])
    async def submit_job(
        request: JobSubmitRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Persist a task for a separately composed DurableWorker to execute."""
        principal_id = authenticated_principal(authorization)
        try:
            return await get_store().submit(
                request.task, principal_id=principal_id,
                idempotency_key=request.idempotency_key,
            )
        except IdempotencyConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

    @application.get("/v1/tool-approvals", tags=["security"])
    async def list_tool_approvals(
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        if persistent_approvals is None:
            raise HTTPException(status_code=404, detail="Persistent approval inbox is not configured")
        return {"approvals": await persistent_approvals.list_pending(principal_id)}

    @application.post("/v1/tool-approvals/{approval_id}/decision", tags=["security"])
    async def decide_tool_approval(
        approval_id: str,
        body: ApprovalDecisionRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        if persistent_approvals is None:
            raise HTTPException(status_code=404, detail="Persistent approval inbox is not configured")
        changed = await persistent_approvals.decide(
            approval_id, principal_id, approve=body.approve,
        )
        if not changed:
            raise HTTPException(status_code=404, detail="Pending approval not found or expired")
        return {"id": approval_id, "status": "approved" if body.approve else "denied"}

    @application.get("/v1/jobs", tags=["jobs"])
    async def list_jobs(
        authorization: str | None = Header(default=None),
        limit: int = Query(default=50, ge=1, le=200),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        return {"jobs": await get_store().list(principal_id=principal_id, limit=limit)}


    @application.get("/v1/jobs/{job_id}/recovery", tags=["jobs"])
    async def inspect_job_recovery(
        job_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Read-only owner-scoped view of durable execution recovery state."""
        principal_id = authenticated_principal(authorization)
        try:
            return await get_store().recovery_view(job_id, principal_id=principal_id)
        except KeyError:
            raise HTTPException(status_code=404, detail="Job not found") from None

    @application.get("/v1/jobs/{job_id}", tags=["jobs"])
    async def get_job(
        job_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        return await owned_job(job_id, principal_id)

    @application.delete("/v1/jobs/{job_id}", tags=["jobs"])
    async def cancel_job(
        job_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        job = await owned_job(job_id, principal_id)
        if job["status"] in {"completed", "failed", "cancelled"}:
            raise HTTPException(status_code=409, detail="Job is already terminal")
        active_store = get_store()
        if not await active_store.cancel(job_id, principal_id=principal_id):
            raise HTTPException(status_code=409, detail="Job could not be cancelled")
        return await active_store.get(job_id)


    @application.post("/v1/jobs/{job_id}/reconcile", tags=["jobs"])
    async def reconcile_job(
        job_id: str,
        request: JobReconciliationRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Owner-only continuation after manually verifying uncertain side effects."""
        principal_id = authenticated_principal(authorization)
        await owned_job(job_id, principal_id)
        if not request.confirmed_no_side_effect:
            raise HTTPException(
                status_code=409,
                detail="Explicit confirmation that interrupted steps had no side effects is required",
            )
        changed = await get_store().requeue_after_reconciliation(
            job_id,
            principal_id=principal_id,
            confirmed_no_side_effect=request.confirmed_no_side_effect,
            reconciliation_note=request.reconciliation_note,
        )
        if not changed:
            raise HTTPException(status_code=409, detail="Job is not eligible for owner reconciliation")
        return await get_store().get_owned(job_id, principal_id=principal_id)

    return application


app = create_app()
