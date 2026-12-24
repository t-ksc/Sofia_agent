import pytest

from sofia_runtime.agent_directory import SQLiteAgentDirectory
from sofia_runtime.jobs import SQLiteJobStore
from sofia_runtime.supervisor import JobSupervisor
from sofia_runtime.recovery import EffectState, RecoveryAction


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


@pytest.mark.asyncio
async def test_supervisor_reports_agent_liveness_without_mutating_status(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    await directory.register_many(
        owner_principal_id="owner",
        agents=[
            {"agent_id": "leader", "role": "leader", "team_id": "team-1"},
            {"agent_id": "worker", "role": "worker", "team_id": "team-1"},
            {"agent_id": "paused-agent", "role": "worker", "team_id": "team-1"},
        ],
    )
    assert await directory.heartbeat(owner_principal_id="owner", agent_id="leader")
    assert await directory.set_status(
        owner_principal_id="owner", agent_id="paused-agent", status="paused",
    )
    supervisor = JobSupervisor(
        store, agent_directory=directory, stale_after_seconds=60,
    )
    report = await supervisor.inspect_agents(owner_principal_id="owner")
    health = {agent["agent_id"]: agent["health"] for agent in report["agents"]}
    assert health == {
        "leader": "healthy",
        "worker": "not_seen",
        "paused-agent": "paused",
    }
    assert report["automatic_restart"] is False
    assert (await directory.get(
        owner_principal_id="owner", agent_id="worker",
    ))["status"] == "active"


@pytest.mark.asyncio
async def test_agent_heartbeat_cannot_revive_paused_or_revoked_identity(tmp_path):
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    await directory.register(
        owner_principal_id="owner", agent_id="agent-1", role="worker",
    )
    assert await directory.set_status(
        owner_principal_id="owner", agent_id="agent-1", status="revoked",
    )
    assert not await directory.heartbeat(
        owner_principal_id="owner", agent_id="agent-1",
    )



@pytest.mark.asyncio
async def test_supervisor_advises_recovery_without_mutating_job(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    job = await store.submit(
        "fetch remote metadata", principal_id="owner", retry_safe=True,
    )
    assert await store.claim(job["id"], worker_id="worker-a", lease_seconds=60)
    assert await store.finish(
        job["id"], worker_id="worker-a",
        error="service temporarily unavailable",
    )
    supervisor = JobSupervisor(store)
    proposal = await supervisor.advise_recovery(
        job["id"], owner_principal_id="owner",
        effect_state=EffectState.NONE_CONFIRMED,
    )
    assert proposal["action"] == RecoveryAction.RETRY_SAME_AGENT.value
    assert proposal["requires_owner_approval"] is True
    assert (await store.get(job["id"]))["status"] == "failed"
    with pytest.raises(KeyError):
        await supervisor.advise_recovery(
            job["id"], owner_principal_id="other",
            effect_state=EffectState.NONE_CONFIRMED,
        )
