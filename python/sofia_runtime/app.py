"""Authenticated FastAPI composition for the additive Sofia Python runtime."""
from __future__ import annotations

import asyncio
import hmac
from dataclasses import asdict
from pathlib import Path
from typing import Any, Callable

from fastapi import FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from .army import ArmyConflictError, ArmyDefinition, ArmyNotFoundError, SQLiteArmyStore
from .army_metrics import (
    SQLiteArmyMetricsStore, build_agent_recommendations, build_capability_matches,
)
from .audit import SQLiteHMACAuditSink
from .approvals import SQLiteApprovalStore
from .brain import PlanVerifier
from .budget import BudgetExceededError, BudgetPolicy, SQLiteBudgetLedger
from .config import Settings
from .events import SQLiteRunEventStore
from .jobs import SQLiteJobStore
from .model import create_brain
from .runtime import compose_project_gateway
from .sandbox import BubblewrapProcessRunner
from .security import ExecutionPolicy, load_policy_from_env
from .tools import ApprovalHandler, AuditSink, RegistryToolGateway
from .usage import ProviderUsage, SQLiteProviderUsageLedger
from .worker import DurableWorker


class RunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task: str = Field(min_length=1, max_length=20_000)


class BudgetPolicyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    window_seconds: int = Field(ge=1, le=31_536_000)
    max_requests: int | None = Field(default=None, ge=0)
    max_tokens: int | None = Field(default=None, ge=0)


class ArmyUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_version: int = Field(ge=1)
    definition: ArmyDefinition


class ApprovalDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    approve: bool


class ArmyExecuteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    task: str = Field(min_length=1, max_length=20_000)
    task_type: str | None = Field(default=None, min_length=1, max_length=100, pattern=r"^[\w][\w .-]*$")
    max_agents: int = Field(default=16, ge=2, le=64)


class ArmyMatchRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    task_type: str = Field(min_length=1, max_length=100, pattern=r"^[\w][\w .-]*$")


class JobSubmitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task: str = Field(min_length=1, max_length=20_000)


class JobReconciliationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    confirmed_no_side_effect: bool
    reconciliation_note: str = Field(min_length=12, max_length=2000)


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
    brain_resolver: Callable[[str], Any | None] | None = None,
) -> FastAPI:
    """Build the authenticated API and durable owner-scoped job queue."""
    runtime_settings = settings or Settings()
    run_events = event_store
    usage_ledger: SQLiteProviderUsageLedger | None = None
    budget_ledger: SQLiteBudgetLedger | None = None
    armies = army_store
    project_runtime = None
    persistent_audit = None
    persistent_approvals = None
    process_runner = None
    effective_tool_policy = tool_policy or load_policy_from_env()
    if runtime_settings.sandbox_enabled:
        if gateway is not None:
            raise ValueError("SOFIA_SANDBOX_ENABLED requires Sofia to compose the project gateway from SOFIA_TOOL_ROOT")
        if not runtime_settings.tool_root.strip():
            raise ValueError("SOFIA_SANDBOX_ENABLED requires SOFIA_TOOL_ROOT")
        process_runner = BubblewrapProcessRunner(
            bwrap_path=runtime_settings.sandbox_bwrap_path or None,
            prlimit_path=runtime_settings.sandbox_prlimit_path or None,
            blocked_paths=effective_tool_policy.blocked_paths,
        )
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
            policy=effective_tool_policy,
            approval=tool_approval,
            audit=tool_audit,
            process_runner=process_runner,
        )

    def get_army_store() -> SQLiteArmyStore:
        nonlocal armies
        if armies is None:
            armies = SQLiteArmyStore(str(Path(runtime_settings.state_dir) / "armies.sqlite3"))
            application.state.army_store = armies
        return armies

    def get_army_metrics_store() -> SQLiteArmyMetricsStore:
        return SQLiteArmyMetricsStore(str(Path(runtime_settings.state_dir) / "armies.sqlite3"))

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

    def get_usage_ledger() -> SQLiteProviderUsageLedger:
        nonlocal usage_ledger
        if usage_ledger is None:
            usage_ledger = SQLiteProviderUsageLedger(
                str(Path(runtime_settings.state_dir) / "provider-usage.sqlite3")
            )
            application.state.provider_usage = usage_ledger
        return usage_ledger

    def get_budget_ledger() -> SQLiteBudgetLedger:
        nonlocal budget_ledger
        if budget_ledger is None:
            budget_ledger = SQLiteBudgetLedger(
                str(Path(runtime_settings.state_dir) / "provider-budget.sqlite3")
            )
            application.state.provider_budget = budget_ledger
        return budget_ledger

    async def reserve_provider_budget(event: dict[str, Any]) -> str:
        principal_id = event["principal_id"]
        reservation_id = event["reservation_id"]
        try:
            ledger = get_budget_ledger()
            await ledger.ensure_default_policy(principal_id)
            await ledger.reserve(
                owner_id=principal_id,
                reservation_id=reservation_id,
                request_units=1,
                reserved_tokens=event["reserved_tokens"],
                run_id=event.get("run_id"),
                agent_id=event.get("agent_id"),
                provider=event.get("provider"),
                model=event.get("model"),
            )
        except BudgetExceededError as exc:
            raise HTTPException(status_code=429, detail=str(exc)) from exc
        return reservation_id

    async def settle_provider_budget(event: dict[str, Any]) -> None:
        await get_budget_ledger().settle(
            owner_id=event["principal_id"],
            reservation_id=event["reservation_id"],
            actual_tokens=event["actual_tokens"],
        )

    async def release_provider_budget(event: dict[str, Any]) -> None:
        await get_budget_ledger().release(
            owner_id=event["principal_id"],
            reservation_id=event["reservation_id"],
        )

    async def persist_provider_usage(event: dict[str, Any]) -> None:
        principal_id = event.get("principal_id")
        if not isinstance(principal_id, str) or not principal_id.strip():
            return
        await get_usage_ledger().record(ProviderUsage(
            principal_id=principal_id,
            idempotency_key=str(event["idempotency_key"]),
            provider=str(event["provider"]),
            model=str(event["model"]),
            run_id=str(event["run_id"]),
            agent_id=event.get("agent_id"),
            request_id=event.get("request_id"),
            input_tokens=event.get("input_tokens"),
            output_tokens=event.get("output_tokens"),
            total_tokens=event.get("total_tokens"),
            cost_amount=event.get("cost_amount"),
            cost_currency=event.get("cost_currency"),
        ))

    def attach_usage_observer(target_brain: Any | None) -> None:
        if target_brain is None:
            return
        planner = getattr(target_brain, "planner", None)
        provider = getattr(planner, "provider", None)
        if provider is not None and hasattr(provider, "on_usage"):
            provider.on_usage = persist_provider_usage
            provider.on_budget_reserve = reserve_provider_budget
            provider.on_budget_settle = settle_provider_budget
            provider.on_budget_release = release_provider_budget
        verifier_provider = getattr(getattr(target_brain, "verifier", None), "provider", None)
        if verifier_provider is not None and hasattr(verifier_provider, "on_usage"):
            verifier_provider.on_usage = persist_provider_usage
            verifier_provider.on_budget_reserve = reserve_provider_budget
            verifier_provider.on_budget_settle = settle_provider_budget
            verifier_provider.on_budget_release = release_provider_budget

    composed_brain = brain
    if composed_brain is None and gateway is not None and runtime_settings.model_is_configured:
        composed_brain = create_brain(
            runtime_settings, gateway, verifier=verifier, on_event=persist_brain_event,
            on_usage=persist_provider_usage,
        )
    def attach_event_observer(target_brain: Any | None) -> None:
        if target_brain is None:
            return
        attach_usage_observer(target_brain)
        if getattr(target_brain, "_sofia_event_store_attached", False):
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

    def resolve_profile_brain(profile_id: str) -> Any | None:
        if brain_resolver is None:
            return None
        selected = brain_resolver(profile_id)
        if selected is not None:
            attach_event_observer(selected)
        return selected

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
                brain_resolver=resolve_profile_brain if brain_resolver is not None else None,
            )
    if active_worker is not None and active_worker.store is not store:
        raise ValueError("API and DurableWorker must share the same SQLiteJobStore instance")
    if active_worker is not None and getattr(active_worker, "army_store", None) is None:
        active_worker.army_store = get_army_store()
    if active_worker is not None:
        active_worker.army_metrics_store = get_army_metrics_store()
    if active_worker is not None and brain_resolver is not None and getattr(active_worker, "brain_resolver", None) is None:
        active_worker.brain_resolver = resolve_profile_brain
    application = FastAPI(title="Sofia Agent", version="0.5.0")
    application.state.settings = runtime_settings
    application.state.gateway = gateway
    application.state.project_runtime = project_runtime
    application.state.security_audit = persistent_audit
    application.state.tool_approvals = persistent_approvals
    application.state.process_runner = process_runner
    application.state.brain = composed_brain
    application.state.brain_resolver = brain_resolver
    application.state.job_store = store
    application.state.worker = active_worker
    application.state.run_events = run_events
    application.state.provider_usage = usage_ledger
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
        if (
            effective_tool_policy.allow_shell
            and project_runtime is not None
            and project_runtime.process_runner is None
        ):
            missing.append("isolated_process_sandbox")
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

    @application.get("/v1/budget", tags=["budget"])
    async def get_budget(
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        return await get_budget_ledger().snapshot(owner_id=principal_id)

    @application.get("/v1/budget/reservations", tags=["budget"])
    async def list_budget_reservations(
        authorization: str | None = Header(default=None),
        older_than_seconds: int = Query(default=0, ge=0, le=31_536_000),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> dict[str, Any]:
        """Inspect only the authenticated owner's unresolved provider reservations."""
        principal_id = authenticated_principal(authorization)
        rows = await get_budget_ledger().list_active(
            owner_id=principal_id, older_than_seconds=older_than_seconds, limit=limit,
        )
        return {"reservations": rows, "automatic_expiry": False}

    @application.put("/v1/budget", tags=["budget"])
    async def configure_budget(
        request: BudgetPolicyRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        return await get_budget_ledger().configure(BudgetPolicy(
            owner_id=principal_id,
            window_seconds=request.window_seconds,
            max_requests=request.max_requests,
            max_tokens=request.max_tokens,
        ))

    @application.get("/v1/runs/{run_id}/usage", tags=["agent"])
    async def get_run_usage(
        run_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        return await get_usage_ledger().summary(principal_id=principal_id, run_id=run_id)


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

    @application.get("/v1/armies/{army_id}/performance", tags=["armies"])
    async def army_performance(
        army_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Return owner-scoped observed execution metrics, never inferred accuracy."""
        principal_id = authenticated_principal(authorization)
        try:
            record = await get_army_store().get(principal_id, army_id)
        except ArmyNotFoundError:
            raise HTTPException(status_code=404, detail="Army not found") from None
        metrics = await get_army_metrics_store().summary(
            owner_id=principal_id, army_id=army_id,
        )
        allowed_agent_ids = [agent.id for agent in record["definition"].agents]
        return {
            "army_id": army_id,
            "metrics": metrics,
            "recommendations": build_agent_recommendations(metrics, allowed_agent_ids),
            "selection_policy": "advisory_only",
        }

    @application.post("/v1/armies/{army_id}/match", tags=["armies"])
    async def match_army_capabilities(
        army_id: str,
        request: ArmyMatchRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Return advisory capability matches from the caller's own army only."""
        principal_id = authenticated_principal(authorization)
        try:
            record = await get_army_store().get(principal_id, army_id)
        except ArmyNotFoundError:
            raise HTTPException(status_code=404, detail="Army not found") from None
        metrics = await get_army_metrics_store().summary(
            owner_id=principal_id, army_id=army_id,
        )
        agents = [agent.model_dump() for agent in record["definition"].agents]
        return {
            "army_id": army_id,
            **build_capability_matches(agents, request.task_type, metrics),
        }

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
            await get_army_store().get(principal_id, army_id)
        except ArmyNotFoundError:
            raise HTTPException(status_code=404, detail="Army not found") from None
        return await get_store().submit(
            request.task, principal_id=principal_id,
            payload={
                "kind": "army_execution", "army_id": army_id,
                **({"allocation": {
                    "task_type": request.task_type,
                    "max_agents": request.max_agents,
                }} if request.task_type is not None else {}),
            },
        )

    @application.post("/v1/jobs", status_code=202, tags=["jobs"])
    async def submit_job(
        request: JobSubmitRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Persist a task for a separately composed DurableWorker to execute."""
        principal_id = authenticated_principal(authorization)
        return await get_store().submit(request.task, principal_id=principal_id)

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

    @application.get("/v1/jobs/{job_id}/attempts", tags=["jobs"])
    async def get_job_attempts(
        job_id: str,
        authorization: str | None = Header(default=None),
        limit: int = Query(default=50, ge=1, le=200),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        await owned_job(job_id, principal_id)
        return {
            "job_id": job_id,
            "attempts": await get_store().get_attempts(
                job_id, principal_id=principal_id, limit=limit,
            ),
        }

    @application.get("/v1/jobs/{job_id}", tags=["jobs"])
    async def get_job(
        job_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        return await owned_job(job_id, principal_id)

    @application.post(
        "/v1/jobs/{job_id}/reconcile",
        tags=["jobs"],
    )
    async def requeue_job_after_reconciliation(
        job_id: str,
        request: JobReconciliationRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        await owned_job(job_id, principal_id)
        active_store = get_store()
        try:
            changed = await active_store.requeue_after_reconciliation(
                job_id,
                principal_id=principal_id,
                confirmed_no_side_effect=request.confirmed_no_side_effect,
                reconciliation_note=request.reconciliation_note,
            )
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from None
        if not changed:
            raise HTTPException(
                status_code=409,
                detail="Job is not eligible for reconciliation-based requeue",
            )
        return await active_store.get_owned(job_id, principal_id=principal_id)

    @application.get("/v1/jobs/{job_id}/usage", tags=["jobs"])
    async def get_job_usage(
        job_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        principal_id = authenticated_principal(authorization)
        await owned_job(job_id, principal_id)
        return await get_usage_ledger().summary_for_job(
            principal_id=principal_id, job_id=job_id,
        )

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

    return application


app = create_app()
