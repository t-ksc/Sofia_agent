import time

import pytest

from sofia_runtime.resource_pool import ResourceVector, WorkerPoolSpec
from sofia_runtime.worker_lifecycle import SQLiteWorkerPoolManager


def manager(tmp_path):
    registry = SQLiteWorkerPoolManager(str(tmp_path / "workers.sqlite3"))
    registry.upsert_pool(WorkerPoolSpec(
        pool_id="cpu",capacity=ResourceVector(cpu_millicores=4000,memory_mib=8192),
        min_workers=1,max_workers=4,labels=frozenset({"python","browser"}),
    ))
    return registry


def test_worker_registration_heartbeat_and_lifecycle_transitions(tmp_path):
    registry = manager(tmp_path)
    worker = registry.register_worker(
        worker_id="worker-1",pool_id="cpu",
        capacity=ResourceVector(cpu_millicores=2000,memory_mib=4096),
        labels=("python",),
    )
    assert worker.state == "starting"
    assert worker.started_at is None
    assert registry.heartbeat(worker_id="worker-1")
    active = registry.get_worker("worker-1")
    assert active.state == "active"
    assert active.started_at is not None
    assert active.last_heartbeat_at is not None
    assert registry.transition(worker_id="worker-1",state="draining")
    assert not registry.heartbeat(worker_id="worker-1")
    assert registry.transition(worker_id="worker-1",state="stopped")
    assert registry.get_worker("worker-1").state == "stopped"
    restarted = registry.register_worker(
        worker_id="worker-1",pool_id="cpu",
        capacity=ResourceVector(cpu_millicores=1000,memory_mib=1024),
        labels=("python",),
    )
    assert restarted.state == "starting"


def test_worker_registration_rejects_unknown_disabled_or_over_capacity_pool(tmp_path):
    registry = manager(tmp_path)
    with pytest.raises(ValueError):
        registry.register_worker(
            worker_id="worker-x",pool_id="missing",capacity=ResourceVector(),
        )
    with pytest.raises(ValueError):
        registry.register_worker(
            worker_id="worker-x",pool_id="cpu",
            capacity=ResourceVector(cpu_millicores=5000),
        )
    registry.upsert_pool(WorkerPoolSpec(
        pool_id="disabled",capacity=ResourceVector(),max_workers=1,
    ),enabled=False)
    with pytest.raises(ValueError):
        registry.register_worker(
            worker_id="worker-x",pool_id="disabled",capacity=ResourceVector(),
        )


def test_worker_labels_must_be_pool_subset(tmp_path):
    registry = manager(tmp_path)
    with pytest.raises(ValueError):
        registry.register_worker(
            worker_id="worker-x",pool_id="cpu",capacity=ResourceVector(),
            labels=("gpu",),
        )


def test_mark_stale_workers_as_unhealthy(tmp_path):
    registry = manager(tmp_path)
    registry.register_worker(
        worker_id="worker-stale",pool_id="cpu",capacity=ResourceVector(),
        state="active",
    )
    stale = registry.mark_stale(heartbeat_timeout_seconds=0.001)
    assert stale == ("worker-stale",)
    assert registry.get_worker("worker-stale").state == "unhealthy"
    assert registry.mark_stale(heartbeat_timeout_seconds=1) == ()


def test_pool_status_reports_worker_state_counts(tmp_path):
    registry = manager(tmp_path)
    registry.register_worker(
        worker_id="worker-a",pool_id="cpu",capacity=ResourceVector(),state="active",
    )
    registry.register_worker(
        worker_id="worker-b",pool_id="cpu",capacity=ResourceVector(),state="starting",
    )
    status = registry.pool_status(pool_id="cpu")
    assert status["workers"]["active"] == 1
    assert status["workers"]["starting"] == 1
    assert status["registered_workers"] == 2
    assert status["min_workers"] == 1
    assert status["max_workers"] == 4
