"""Owner-scoped supervision and explicit recovery for interrupted Sofia jobs.

The supervisor never retries an uncertain job automatically. A caller must
reconcile external side effects and explicitly confirm that replay is safe.
"""
from __future__ import annotations

from typing import Any

from .jobs import SQLiteJobStore

UNCERTAIN_PREFIX = "Worker lease expired; execution outcome is uncertain."


class JobSupervisor:
    """Inspect interrupted jobs and perform owner-authorized safe requeue."""

    def __init__(self, store: SQLiteJobStore, *, max_scan: int = 500) -> None:
        if max_scan < 1:
            raise ValueError("max_scan must be positive")
        self.store = store
        self.max_scan = min(max_scan, 500)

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
