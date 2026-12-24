"""Authenticated FastAPI composition for the additive Sofia Python runtime."""
from __future__ import annotations

import hmac
from dataclasses import asdict
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Header, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

from .brain import PlanVerifier
from .config import Settings
from .events import SQLiteRunEventStore
from .model import create_brain
from .tools import RegistryToolGateway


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
) -> FastAPI:
    """Build an API; execution is unavailable until an explicit gateway and auth secret exist."""
    runtime_settings = settings or Settings()
    run_events = event_store or SQLiteRunEventStore(
        str(Path(runtime_settings.state_dir) / "run-events.sqlite3")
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

    return application


app = create_app()
