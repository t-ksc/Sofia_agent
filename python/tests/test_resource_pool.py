import asyncio

import pytest

from sofia_runtime.resource_pool import (
    ResourceVector,
    SQLiteResourceLedger,
    WorkerPoolPlanner,
    WorkerPoolSpec,
)


def test_resource_vector_validates_integer_units_and_capacity():
    with pytest.raises(ValueError):
        ResourceVector(cpu_millicores=True)
    with pytest.raises(ValueError):
        ResourceVector(memory_mib=-1)
    request = ResourceVector(cpu_millicores=500, memory_mib=512)
    assert request.fits(ResourceVector(cpu_millicores=1000, memory_mib=1024))
    assert not request.fits(ResourceVector(cpu_millicores=250, memory_mib=1024))


def test_resource_ledger_reserves_atomically_and_releases_on_completion(tmp_path):
    ledger = SQLiteResourceLedger(str(tmp_path / "resources.sqlite3"))
    capacity = ResourceVector(cpu_millicores=2000, memory_mib=4096, gpu_count=1)
    request = ResourceVector(cpu_millicores=1000, memory_mib=2048, gpu_count=1)
    assert ledger.reserve(job_id="job-a", worker_id="worker-a", request=request, capacity=capacity)
    assert not ledger.reserve(job_id="job-b", worker_id="worker-a", request=request, capacity=capacity)
    assert ledger.usage(worker_id="worker-a") == request
    assert ledger.release(job_id="job-a", worker_id="worker-a")
    assert ledger.usage(worker_id="worker-a") == ResourceVector()


def test_uncertain_reservation_is_not_released_without_owner_reconciliation(tmp_path):
    approvals = {("job-a", "owner-1")}
    ledger = SQLiteResourceLedger(
        str(tmp_path / "resources.sqlite3"),
        approval_verifier=lambda job_id, approver: (job_id, approver) in approvals,
    )
    request = ResourceVector(memory_mib=1024)
    capacity = ResourceVector(memory_mib=2048)
    assert ledger.reserve(job_id="job-a", worker_id="worker-a", request=request, capacity=capacity)
    assert ledger.mark_uncertain(job_id="job-a", worker_id="worker-a")
    assert not ledger.release(job_id="job-a", worker_id="worker-a")
    with pytest.raises(ValueError):
        ledger.reconcile_release(job_id="job-a", approved_by="owner-1", note="owner says release")
    assert ledger.reconcile_release(
        job_id="job-a", approved_by="owner-1",
        note="confirmed process has stopped safely",
    )
    assert ledger.usage(worker_id="worker-a") == ResourceVector()


def test_uncertain_resource_release_rejects_unverified_approver(tmp_path):
    ledger = SQLiteResourceLedger(str(tmp_path / "resources.sqlite3"))
    assert ledger.reserve(
        job_id="job-b", worker_id="worker-a",
        request=ResourceVector(cpu_millicores=100),
        capacity=ResourceVector(cpu_millicores=1000),
    )
    assert ledger.mark_uncertain(job_id="job-b", worker_id="worker-a")
    with pytest.raises(ValueError):
        ledger.reconcile_release(
            job_id="job-b", approved_by="spoofed",
            note="claimed approval but no verifier",
        )


def test_worker_pool_planner_accounts_for_capacity_and_labels():
    pools = (
        WorkerPoolSpec(
            pool_id="cpu", capacity=ResourceVector(cpu_millicores=2000, memory_mib=4096),
            min_workers=1, max_workers=3, labels=frozenset({"python"}),
        ),
        WorkerPoolSpec(
            pool_id="gpu", capacity=ResourceVector(cpu_millicores=4000, memory_mib=8192,
                                                   gpu_count=1, gpu_memory_mib=16384),
            min_workers=0, max_workers=2, labels=frozenset({"python", "gpu"}),
        ),
    )
    jobs = [
        {"resources": {"cpu_millicores": 1500, "memory_mib": 2048},
         "required_labels": ["python"]},
        {"resources": {"cpu_millicores": 1000, "memory_mib": 2048},
         "required_labels": ["python"]},
        {"resources": {"cpu_millicores": 2000, "memory_mib": 4096, "gpu_count": 1},
         "required_labels": ["gpu"]},
    ]
    plan = WorkerPoolPlanner.plan(pools=pools, queued_jobs=jobs, current_workers={"cpu": 1, "gpu": 0})
    assert plan[0].desired_workers == 2
    assert plan[0].queued_jobs_fit == 2
    assert plan[1].desired_workers == 1
    assert plan[1].queued_jobs_fit == 1
