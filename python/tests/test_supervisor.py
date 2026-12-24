import pytest

from sofia_runtime.jobs import SQLiteJobStore
from sofia_runtime.supervisor import JobSupervisor


@pytest.mark.asyncio
async def test_supervisor_reports_uncertain_jobs_without_replaying(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    job = await store.submit("external deployment", principal_id="owner")
    assert await store.claim(job["id"], worker_id="worker-a", lease_seconds=0.01)
    import asyncio
    await asyncio.sleep(0.03)
    assert await store.claim(job["id"], worker_id="worker-b") is None

    supervisor = JobSupervisor(store)
    report = await supervisor.inspect(owner_principal_id="owner")
    assert report["recovery_requires_owner_confirmation"] is True
    assert [item["job_id"] for item in report["uncertain_jobs"]] == [job["id"]]
    assert (await store.get(job["id"]))["status"] == "failed"


@pytest.mark.asyncio
async def test_supervisor_recovery_requires_owner_and_explicit_safe_confirmation(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    job = await store.submit("external action", principal_id="owner")
    assert await store.claim(job["id"], worker_id="worker-a", lease_seconds=0.01)
    import asyncio
    await asyncio.sleep(0.03)
    assert await store.claim(job["id"], worker_id="worker-b") is None

    supervisor = JobSupervisor(store)
    with pytest.raises(ValueError):
        await supervisor.recover(
            job["id"], owner_principal_id="owner",
            confirmed_no_side_effect=False,
            reconciliation_note="External system not checked",
        )
    assert not await supervisor.recover(
        job["id"], owner_principal_id="other",
        confirmed_no_side_effect=True,
        reconciliation_note="Checked external system; no action occurred",
    )
    assert await supervisor.recover(
        job["id"], owner_principal_id="owner",
        confirmed_no_side_effect=True,
        reconciliation_note="Checked external system; no action occurred",
    )
    assert (await store.get(job["id"]))["status"] == "queued"
