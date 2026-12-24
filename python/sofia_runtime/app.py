"""Authenticated FastAPI composition for the additive Sofia Python runtime."""
from __future__ import annotations

import hmac
import sqlite3
from dataclasses import asdict
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field, StrictInt

from .brain import PlanVerifier
from .agent_directory import SQLiteAgentDirectory
from .army import AgentArmy, AgentSpec, AgentTask
from .capabilities import CapabilityGrant, CapabilityPolicy, Effect
from .capability_registry import SQLiteCapabilityRegistry
from .config import Settings
from .events import SQLiteRunEventStore
from .model import create_brain
from .tools import RegistryToolGateway
from .recovery import EffectState
from .supervisor import JobSupervisor


class RunRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    task: str = Field(min_length=1, max_length=20_000)


class AgentRegistrationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: str = Field(min_length=1, max_length=256)
    role: str = Field(min_length=1, max_length=128)


class AgentStatusRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    status: str = Field(pattern="^(active|paused|revoked)$")



class TeamCapabilityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    capability: str = Field(min_length=2, max_length=128)
    scopes: list[str] = Field(min_length=1, max_length=64)
    effects: list[Effect] = Field(min_length=1, max_length=4)
    approval_required: bool = False


class TeamAgentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: str = Field(min_length=1, max_length=256)
    role: str = Field(min_length=1, max_length=128)
    parent_agent_id: str | None = Field(default=None, max_length=256)
    capabilities: list[TeamCapabilityRequest] = Field(default_factory=list, max_length=64)
    labels: list[str] = Field(default_factory=list, max_length=32)


class TeamTaskRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agent_id: str = Field(default="", max_length=256)
    task: str = Field(min_length=1, max_length=20_000)
    capability_scope: str = Field(default="default", min_length=1, max_length=256)
    task_key: str | None = Field(default=None, min_length=1, max_length=128)
    depends_on: list[str] = Field(default_factory=list, max_length=64)
    retry_safe: bool = False
    max_attempts: int = Field(default=1, ge=1, le=10)
    timeout_seconds: float | None = Field(default=None, ge=0.1, le=86400)
    priority: int = Field(default=0, ge=-100, le=100)
    required_labels: list[str] = Field(default_factory=list, max_length=32)
    required_capabilities: list[str] = Field(default_factory=list, max_length=64)
    required_effects: list[Effect] = Field(default_factory=list, max_length=4)
    preferred_role: str | None = Field(default=None, max_length=128)
    max_agent_load: int = Field(default=64, ge=1, le=500)
    resource_requirements: dict[str, StrictInt] = Field(default_factory=dict)


class TeamCreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    agents: list[TeamAgentRequest] = Field(min_length=1, max_length=32)
    tasks: list[TeamTaskRequest] = Field(min_length=1, max_length=256)


class RecoveryAdviceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    effect_state: EffectState = EffectState.UNKNOWN
    failed_agent_unavailable: bool = False


class CapabilityGrantRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    principal_id: str = Field(min_length=1, max_length=256)
    capability: str = Field(min_length=2, max_length=128)
    scopes: list[str] = Field(min_length=1, max_length=64)
    effects: list[Effect] = Field(min_length=1, max_length=4)
    approval_required: bool = False
    expires_at: float | None = None


def create_app(
    settings: Settings | None = None,
    *,
    gateway: RegistryToolGateway | None = None,
    brain: Any | None = None,
    verifier: PlanVerifier | None = None,
    event_store: SQLiteRunEventStore | None = None,
    capability_registry: SQLiteCapabilityRegistry | None = None,
    owner_capability_policy: CapabilityPolicy | None = None,
    agent_army: AgentArmy | None = None,
) -> FastAPI:
    """Build an API; execution is unavailable until an explicit gateway and auth secret exist."""
    runtime_settings = settings or Settings()
    run_events = event_store or SQLiteRunEventStore(
        str(Path(runtime_settings.state_dir) / "run-events.sqlite3")
    )
    agent_directory = SQLiteAgentDirectory(str(Path(runtime_settings.state_dir) / 'agents.sqlite3'))
    if agent_army is not None:
        if agent_army.agent_directory is None:
            agent_army.agent_directory = agent_directory
        elif agent_army.agent_directory.database != agent_directory.database:
            raise ValueError("AgentArmy and API must share the same persistent agent directory")
    grants_registry = capability_registry or SQLiteCapabilityRegistry(
        str(Path(runtime_settings.state_dir) / "capabilities.sqlite3")
    )

    async def persist_brain_event(event: dict[str, Any]) -> None:
        # The owner comes from authenticated server configuration, never event data.
        run_id = event.get("run_id")
        if not isinstance(run_id, str) or not run_id:
            raise ValueError("Brain event is missing its run_id")
        await run_events.append(
            run_id, principal_id=runtime_settings.api_principal_id, event=event,
        )

    composed_brain = brain
    if composed_brain is None and gateway is not None and runtime_settings.model_is_configured:
        composed_brain = create_brain(
            runtime_settings, gateway, verifier=verifier, on_event=persist_brain_event,
        )
    elif composed_brain is not None:
        # Preserve an injected Brain's observer while adding durable event persistence.
        previous_observer = getattr(composed_brain, "on_event", None)

        async def combined_observer(event: dict[str, Any]) -> None:
            if previous_observer is not None:
                await previous_observer(event)
            await persist_brain_event(event)

        if hasattr(composed_brain, "on_event"):
            composed_brain.on_event = combined_observer

    application = FastAPI(title="Sofia Agent", version="0.4.0")
    application.state.settings = runtime_settings
    application.state.gateway = gateway
    application.state.brain = composed_brain
    application.state.run_events = run_events
    application.state.capability_registry = grants_registry
    application.state.agent_directory = agent_directory
    application.state.agent_army = agent_army
    job_supervisor = (
        JobSupervisor(agent_army.store, agent_directory=agent_directory)
        if agent_army is not None else None
    )
    application.state.job_supervisor = job_supervisor

    if gateway is not None and owner_capability_policy is not None:
        grants_registry.attach_policy_provider(
            gateway,
            owner_principal_id=runtime_settings.api_principal_id,
            base_policy=owner_capability_policy,
        )

    def authenticate(authorization: str | None) -> None:
        expected = runtime_settings.api_bearer_token.get_secret_value()
        if not expected:
            raise HTTPException(status_code=503, detail="API execution is not configured")
        scheme, _, supplied = (authorization or "").partition(" ")
        if scheme.lower() != "bearer" or not supplied or not hmac.compare_digest(supplied, expected):
            raise HTTPException(
                status_code=401, detail="Unauthorized",
                headers={"WWW-Authenticate": "Bearer"},
            )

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
        if composed_brain is None:
            missing.append("brain")
        return {"ready": not missing, "runtime": "python", "missing": missing}

    @application.post("/v1/runs", tags=["agent"])
    async def run_task(
        request: RunRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        authenticate(authorization)
        if gateway is None or composed_brain is None:
            raise HTTPException(status_code=503, detail="Brain and Tool Gateway are not ready")
        result = await composed_brain.run(
            request.task,
            principal_id=runtime_settings.api_principal_id,
        )
        return asdict(result)

    @application.get("/v1/runs/{run_id}/events", tags=["agent"])
    async def list_run_events(
        run_id: str,
        authorization: str | None = Header(default=None),
        after: int = Query(default=0, ge=0),
        limit: int = Query(default=100, ge=1, le=200),
    ) -> dict[str, Any]:
        authenticate(authorization)
        events = await run_events.list(
            run_id, principal_id=runtime_settings.api_principal_id,
            after=after, limit=limit,
        )
        return {"run_id": run_id, "events": events}


    @application.post("/v1/agents", tags=["agents"])
    async def register_agent(
        request: AgentRegistrationRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        authenticate(authorization)
        try:
            return await agent_directory.register(
                owner_principal_id=runtime_settings.api_principal_id,
                agent_id=request.agent_id,
                role=request.role,
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(status_code=409, detail="Agent identity already exists") from exc
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    @application.get("/v1/agents", tags=["agents"])
    async def list_agents(
        authorization: str | None = Header(default=None),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> dict[str, Any]:
        authenticate(authorization)
        return {"agents": await agent_directory.list(
            owner_principal_id=runtime_settings.api_principal_id, limit=limit,
        )}

    @application.patch("/v1/agents/{agent_id}/status", tags=["agents"])
    async def update_agent_status(
        agent_id: str,
        request: AgentStatusRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, bool]:
        authenticate(authorization)
        changed = await agent_directory.set_status(
            owner_principal_id=runtime_settings.api_principal_id,
            agent_id=agent_id, status=request.status,
        )
        if not changed:
            raise HTTPException(status_code=404, detail="Agent not found or revoked identity is terminal")
        return {"updated": True}


    @application.post("/v1/teams", tags=["agent-army"])
    async def create_agent_team(
        request: TeamCreateRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        authenticate(authorization)
        if agent_army is None:
            raise HTTPException(status_code=503, detail="AgentArmy is not configured")
        # Requested grants are grouped per agent and intersected with the trusted
        # owner policy by AgentArmy; request data never defines the owner.
        specs = tuple(
            AgentSpec(
                agent_id=item.agent_id,
                role=item.role,
                capabilities=tuple(
                    CapabilityGrant(
                        principal_id=item.agent_id,
                        capability=capability.capability,
                        scopes=frozenset(capability.scopes),
                        effects=frozenset(capability.effects),
                        approval_required=capability.approval_required,
                    ) for capability in item.capabilities
                ),
                parent_agent_id=item.parent_agent_id,
                labels=tuple(item.labels),
            )
            for item in request.agents
        )
        try:
            submission = await agent_army.create_team(
                owner_principal_id=runtime_settings.api_principal_id,
                parent_policy=owner_capability_policy or CapabilityPolicy(),
                agents=specs,
                tasks=tuple(AgentTask(
                    agent_id=item.agent_id, task=item.task,
                    capability_scope=item.capability_scope,
                    task_key=item.task_key,
                    depends_on=tuple(item.depends_on),
                    retry_safe=item.retry_safe,
                    max_attempts=item.max_attempts,
                    timeout_seconds=item.timeout_seconds,
                    priority=item.priority,
                    required_labels=tuple(item.required_labels),
                    required_capabilities=tuple(item.required_capabilities),
                    required_effects=tuple(item.required_effects),
                    preferred_role=item.preferred_role,
                    max_agent_load=item.max_agent_load,
                    resource_requirements=item.resource_requirements,
                ) for item in request.tasks),
            )
        except sqlite3.IntegrityError as exc:
            raise HTTPException(status_code=409, detail="Agent identity already exists") from exc
        except (ValueError, PermissionError, LookupError) as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        return {
            "team_id": submission.team_id,
            "job_ids": list(submission.job_ids),
            "agents": list(submission.delegated_policies),
        }

    @application.get("/v1/supervisor/jobs", tags=["agent-army"])
    async def inspect_supervised_jobs(
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Inspect owner-scoped interrupted jobs; never trigger recovery."""
        authenticate(authorization)
        if job_supervisor is None:
            raise HTTPException(status_code=503, detail="Durable AgentArmy job store is not configured")
        return await job_supervisor.inspect(owner_principal_id=runtime_settings.api_principal_id)

    @application.get("/v1/supervisor/agents", tags=["agent-army"])
    async def inspect_supervised_agents(
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Inspect owner-scoped agent heartbeat health without lifecycle changes."""
        authenticate(authorization)
        if job_supervisor is None:
            raise HTTPException(status_code=503, detail="Durable AgentArmy supervisor is not configured")
        try:
            return await job_supervisor.inspect_agents(
                owner_principal_id=runtime_settings.api_principal_id,
            )
        except RuntimeError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc

    @application.post("/v1/jobs/{job_id}/recovery-advice", tags=["agent-army"])
    async def advise_job_recovery(
        job_id: str,
        request: RecoveryAdviceRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        """Return conservative recovery advice; never requeue or execute the job."""
        authenticate(authorization)
        if job_supervisor is None:
            raise HTTPException(status_code=503, detail="Durable AgentArmy job store is not configured")
        try:
            proposal = await job_supervisor.advise_recovery(
                job_id,
                owner_principal_id=runtime_settings.api_principal_id,
                effect_state=request.effect_state,
                # Checkpoint provenance must be verified server-side before resume advice.
                checkpoint_available=False,
                failed_agent_unavailable=request.failed_agent_unavailable,
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail="Job not found") from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        return proposal

    @application.get("/v1/teams/{team_id}", tags=["agent-army"])
    async def get_agent_team_status(
        team_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        authenticate(authorization)
        if agent_army is None:
            raise HTTPException(status_code=503, detail="AgentArmy is not configured")
        status = await agent_army.get_team_status(
            owner_principal_id=runtime_settings.api_principal_id, team_id=team_id,
        )
        if status["status"] == "not_found":
            raise HTTPException(status_code=404, detail="Team not found")
        if agent_army.agent_directory is not None:
            status["members"] = await agent_army.agent_directory.list_team(
                owner_principal_id=runtime_settings.api_principal_id, team_id=team_id,
            )
        return status

    @application.post("/v1/capabilities/grants", tags=["capabilities"])
    async def create_capability_grants(
        request: CapabilityGrantRequest,
        authorization: str | None = Header(default=None),
    ) -> dict[str, Any]:
        authenticate(authorization)
        if owner_capability_policy is None:
            raise HTTPException(status_code=503, detail="Trusted owner capability policy is not configured")
        try:
            grant_ids = await grants_registry.grant(
                owner_principal_id=runtime_settings.api_principal_id,
                actor_principal_id=runtime_settings.api_principal_id,
                parent_policy=owner_capability_policy,
                grants=(CapabilityGrant(
                    principal_id=request.principal_id,
                    capability=request.capability,
                    scopes=frozenset(request.scopes),
                    effects=frozenset(request.effects),
                    approval_required=request.approval_required,
                ),),
                expires_at=request.expires_at,
            )
        except (ValueError, PermissionError) as exc:
            raise HTTPException(status_code=403, detail=str(exc)) from exc
        return {"grant_ids": grant_ids}

    @application.delete("/v1/capabilities/grants/{grant_id}", tags=["capabilities"])
    async def revoke_capability_grant(
        grant_id: str,
        authorization: str | None = Header(default=None),
    ) -> dict[str, bool]:
        authenticate(authorization)
        revoked = await grants_registry.revoke(
            grant_id,
            owner_principal_id=runtime_settings.api_principal_id,
            actor_principal_id=runtime_settings.api_principal_id,
        )
        if not revoked:
            raise HTTPException(status_code=404, detail="Capability grant not found")
        return {"revoked": True}

    @application.get("/v1/capabilities/audit", tags=["capabilities"])
    async def capability_audit(
        authorization: str | None = Header(default=None),
        limit: int = Query(default=100, ge=1, le=500),
    ) -> dict[str, Any]:
        authenticate(authorization)
        entries = await grants_registry.audit_log(
            owner_principal_id=runtime_settings.api_principal_id,
            actor_principal_id=runtime_settings.api_principal_id,
            limit=limit,
        )
        return {"entries": entries}

    return application


app = create_app()
