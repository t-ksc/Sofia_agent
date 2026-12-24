"""Owner-scoped supervision and explicit recovery for interrupted Sofia jobs.

The supervisor never retries an uncertain job automatically. A caller must
reconcile external side effects and explicitly confirm that replay is safe.
"""
from __future__ import annotations

import time
from typing import Any

from .agent_directory import SQLiteAgentDirectory
from .jobs import SQLiteJobStore

UNCERTAIN_PREFIX = "Worker lease expired; execution outcome is uncertain."


class JobSupervisor:
    """Inspect interrupted jobs and perform owner-authorized safe requeue."""

    def __init__(
        self,
        store: SQLiteJobStore,
        *,
        agent_directory: SQLiteAgentDirectory | None = None,
        max_scan: int = 500,
        stale_after_seconds: float = 90,
    ) -> None:
        if max_scan < 1:
            raise ValueError("max_scan must be positive")
        if stale_after_seconds <= 0:
            raise ValueError("stale_after_seconds must be positive")
        self.store = store
        self.agent_directory = agent_directory
        self.max_scan = min(max_scan, 500)
        self.stale_after_seconds = stale_after_seconds

    async def inspect(self, *, owner_principal_id: str) -> dict[str, Any]:
        owner = owner_principal_id.strip()
        if not owner:
            raise ValueError("owner_principal_id is required")
        jobs = await self.store.list(principal_id=owner, limit=self.max_scan)
        uncertain = [
            {
                "job_id": job["id"],
                "task": job["task"],
                "updated_at": job["updated_at"],
                "error": job.get("error"),
                "reconciled_at": job.get("reconciled_at"),
                "reconciliation_note": job.get("reconciliation_note"),
            }
            for job in jobs
            if job.get("status") == "failed"
            and str(job.get("error") or "").startswith(UNCERTAIN_PREFIX)
        ]
        return {
            "owner_principal_id": owner,
            "scanned": len(jobs),
            "uncertain_jobs": uncertain,
            "recovery_requires_owner_confirmation": True,
        }

    async def recover(
        self,
        job_id: str,
        *,
        owner_principal_id: str,
        confirmed_no_side_effect: bool,
        reconciliation_note: str,
    ) -> bool:
        """Requeue only after owner verifies that replay cannot duplicate effects."""
        return await self.store.requeue_after_reconciliation(
            job_id,
            principal_id=owner_principal_id,
            confirmed_no_side_effect=confirmed_no_side_effect,
            reconciliation_note=reconciliation_note,
        )


    async def inspect_agents(self, *, owner_principal_id: str) -> dict[str, Any]:
        """Report owner-scoped agent liveness without changing agent lifecycle state."""
        if self.agent_directory is None:
            raise RuntimeError("agent_directory is required for agent health inspection")
        owner = owner_principal_id.strip()
        if not owner:
            raise ValueError("owner_principal_id is required")
        agents = await self.agent_directory.list(owner_principal_id=owner, limit=self.max_scan)
        now = time.time()
        report: list[dict[str, Any]] = []
        for agent in agents:
            status = str(agent.get("status") or "unknown")
            heartbeat = agent.get("last_heartbeat_at")
            age = max(0.0, now - float(heartbeat)) if heartbeat is not None else None
            if status != "active":
                health = status
            elif age is None:
                health = "not_seen"
            elif age > self.stale_after_seconds:
                health = "stale"
            else:
                health = "healthy"
            report.append({
                "agent_id": agent["agent_id"],
                "role": agent["role"],
                "team_id": agent.get("team_id"),
                "status": status,
                "health": health,
                "last_heartbeat_at": heartbeat,
                "heartbeat_age_seconds": age,
            })
        counts = {key: sum(item["health"] == key for item in report)
                  for key in ("healthy", "stale", "not_seen", "paused", "revoked")}
        return {
            "owner_principal_id": owner,
            "scanned": len(report),
            "stale_after_seconds": self.stale_after_seconds,
            "counts": counts,
            "agents": report,
            "automatic_restart": False,
        }
