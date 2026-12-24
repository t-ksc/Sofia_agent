from __future__ import annotations

import pytest

from sofia_runtime.development import DevelopmentTaskError, DevelopmentTaskStore


@pytest.mark.asyncio
async def test_proposal_requires_owner_approval_before_worker_can_claim(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await store.propose(
        owner_id="owner-a",
        source="repository-audit",
        title="Repair missing test coverage",
        description="Add tests for the worker recovery path.",
        risk="medium",
    )
    assert task["status"] == "proposed"
    assert await store.claim_next(worker_id="worker-a") is None

    approved = await store.approve(task["id"], owner_id="owner-a", approved_by="owner-a")
    assert approved["status"] == "queued"
    claimed = await store.claim_next(worker_id="worker-a")
    assert claimed is not None
    assert claimed["id"] == task["id"]
    assert claimed["attempts"] == 1


@pytest.mark.asyncio
async def test_owner_isolation_and_worker_lease_are_enforced(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await store.propose(
        owner_id="owner-a",
        source="test",
        title="Low risk documentation",
        description="Update docs.",
        risk="low",
        requires_approval=False,
    )
    with pytest.raises(KeyError):
        await store.approve(task["id"], owner_id="owner-b", approved_by="owner-b")

    claimed = await store.claim_next(worker_id="worker-a")
    assert claimed is not None
    with pytest.raises(DevelopmentTaskError):
        await store.finish(task["id"], worker_id="worker-b", result={"ok": True})

    completed = await store.finish(task["id"], worker_id="worker-a", result={"ok": True})
    assert completed["status"] == "completed"
    assert completed["result"] == {"ok": True}


@pytest.mark.asyncio
async def test_idempotent_proposals_and_rejection(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    args = {
        "owner_id": "owner-a",
        "source": "scheduled-scan",
        "title": "Inspect dependency updates",
        "description": "Review dependency changes.",
        "idempotency_key": "scan:2026-12-24",
    }
    first = await store.propose(**args)
    second = await store.propose(**args)
    assert first["id"] == second["id"]

    rejected = await store.reject(first["id"], owner_id="owner-a", rejected_by="owner-a")
    assert rejected["status"] == "rejected"
    assert await store.claim_next(worker_id="worker-a") is None


@pytest.mark.asyncio
async def test_expired_worker_lease_is_reclaimed(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await store.propose(
        owner_id="owner-a",
        source="manual",
        title="Run test suite",
        description="Run tests and report failures.",
        requires_approval=False,
    )
    first = await store.claim_next(worker_id="worker-a", lease_seconds=0.001)
    assert first is not None
    import time
    time.sleep(0.01)

    second = await store.claim_next(worker_id="worker-b")
    assert second is not None
    assert second["id"] == task["id"]
    assert second["attempts"] == 2


@pytest.mark.asyncio
async def test_patch_approval_verification_is_owner_scoped_and_state_bound(tmp_path):
    store = DevelopmentTaskStore(str(tmp_path / "development.sqlite3"))
    task = await store.propose(
        owner_id="owner-a",
        source="patch-proposal",
        title="Update a module",
        description="Apply a reviewed patch in an isolated copy.",
    )

    digest = "a" * 64
    await store.bind_patch_proposal(
        task["id"], owner_id="owner-a", artifact_sha256=digest,
    )
    with pytest.raises(DevelopmentTaskError, match="different patch artifact"):
        await store.bind_patch_proposal(
            task["id"], owner_id="owner-a", artifact_sha256="b" * 64,
        )
    assert not await store.verify_patch_approval(
        task["id"], owner_id="owner-a", approved_by="owner-a",
        artifact_sha256=digest,
    )
    await store.approve(task["id"], owner_id="owner-a", approved_by="owner-a")
    assert await store.verify_patch_approval(
        task["id"], owner_id="owner-a", approved_by="owner-a",
        artifact_sha256=digest,
    )
    assert not await store.verify_patch_approval(
        task["id"], owner_id="owner-a", approved_by="owner-a",
        artifact_sha256="b" * 64,
    )
    assert not await store.verify_patch_approval(
        task["id"], owner_id="owner-b", approved_by="owner-a",
        artifact_sha256=digest,
    )
    assert not await store.verify_patch_approval(
        task["id"], owner_id="owner-a", approved_by="owner-b",
        artifact_sha256=digest,
    )

    claimed = await store.claim_next(worker_id="worker-a")
    assert claimed is not None
    assert await store.verify_patch_approval(
        task["id"], owner_id="owner-a", approved_by="owner-a",
        artifact_sha256=digest,
    )
    await store.finish(task["id"], worker_id="worker-a", result={"ok": True})
    assert not await store.verify_patch_approval(
        task["id"], owner_id="owner-a", approved_by="owner-a",
        artifact_sha256=digest,
    )
