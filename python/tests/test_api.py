from dataclasses import dataclass

from fastapi.testclient import TestClient
import json
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings
from sofia_runtime.jobs import SQLiteJobStore


@dataclass
class FakeResult:
    run_id: str = "run-test"
    state: str = "completed"
    completed: bool = True
    summary: str = "done"
    observations: list = None

    def __post_init__(self):
        if self.observations is None:
            self.observations = []


class FakeBrain:
    def __init__(self):
        self.principal_id = None

    async def run(self, task: str, *, principal_id: str):
        self.principal_id = principal_id
        return FakeResult(summary=task)


def settings(**overrides):
    values = {
        "api_bearer_token": SecretStr("test-token"),
        "api_principal_id": "test-owner",
        "model_base_url": "https://model.example.test/v1",
        "model_api_key": SecretStr("model-secret"),
        "model_name": "test-model",
    }
    values.update(overrides)
    return Settings(**values)


def auth():
    return {"Authorization": "Bearer test-token"}


def test_health_and_readiness_are_distinct(tmp_path):
    app = create_app(Settings(state_dir=str(tmp_path)))
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    response = client.get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "SOFIA_API_BEARER_TOKEN" in response.json()["missing"]


def test_run_requires_configured_bearer_token(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    client = TestClient(app)
    assert client.post("/v1/runs", json={"task": "hello"}).status_code == 401
    assert client.post(
        "/v1/runs", headers={"Authorization": "Bearer wrong"},
        json={"task": "hello"},
    ).status_code == 401


def test_run_uses_injected_brain_and_configured_principal(tmp_path):
    brain = FakeBrain()
    app = create_app(settings(state_dir=str(tmp_path)), gateway=object(), brain=brain)
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers=auth(), json={"task": "check runtime"},
    )
    assert response.status_code == 200
    assert response.json()["summary"] == "check runtime"
    assert brain.principal_id == "test-owner"


def test_run_rejects_extra_request_fields(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers=auth(),
        json={"task": "hello", "principal_id": "attacker"},
    )
    assert response.status_code == 422


def test_run_fails_closed_when_token_is_not_configured(tmp_path):
    app = create_app(Settings(state_dir=str(tmp_path)), brain=FakeBrain())
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers={"Authorization": "Bearer anything"},
        json={"task": "hello"},
    )
    assert response.status_code == 503


def test_readiness_requires_explicit_tool_gateway_even_with_injected_brain(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    response = TestClient(app).get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "tool_gateway" in response.json()["missing"]


def test_run_fails_closed_without_gateway_even_if_brain_is_injected(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    response = TestClient(app).post(
        "/v1/runs", headers=auth(), json={"task": "must not execute"},
    )
    assert response.status_code == 503


def test_durable_job_api_submit_list_get_and_owner_isolation(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), job_store=store))
    submitted = client.post("/v1/jobs", headers=auth(), json={"task": "run an audit"})
    assert submitted.status_code == 202
    job = submitted.json()
    assert job["status"] == "queued"
    assert job["principal_id"] == "test-owner"

    listed = client.get("/v1/jobs", headers=auth())
    assert listed.status_code == 200
    assert [item["id"] for item in listed.json()["jobs"]] == [job["id"]]
    assert client.get(f"/v1/jobs/{job['id']}", headers=auth()).json()["task"] == "run an audit"

    other_client = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        job_store=store,
    ))
    assert other_client.get(f"/v1/jobs/{job['id']}", headers=auth()).status_code == 404
    assert other_client.get("/v1/jobs", headers=auth()).json()["jobs"] == []


def test_durable_job_api_requires_auth_and_rejects_extra_fields(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    assert client.post("/v1/jobs", json={"task": "secret"}).status_code == 401
    assert client.post(
        "/v1/jobs", headers=auth(),
        json={"task": "secret", "principal_id": "attacker"},
    ).status_code == 422


def test_durable_job_api_owner_can_cancel_and_cannot_cancel_terminal_job(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), job_store=store))
    submitted = client.post("/v1/jobs", headers=auth(), json={"task": "cancel me"})
    job_id = submitted.json()["id"]
    cancelled = client.delete(f"/v1/jobs/{job_id}", headers=auth())
    assert cancelled.status_code == 200
    assert cancelled.json()["status"] == "cancelled"
    assert client.delete(f"/v1/jobs/{job_id}", headers=auth()).status_code == 409


def test_injected_durable_worker_starts_and_stops_with_api_lifespan(tmp_path):
    import asyncio

    class FakeWorker:
        def __init__(self, store):
            self.store = store
            self.started = False

        async def serve(self, *, poll_interval, stop):
            self.started = True
            await stop.wait()

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    worker = FakeWorker(store)
    app = create_app(settings(state_dir=str(tmp_path)), job_store=store, worker=worker)
    with TestClient(app):
        assert worker.started is True
        assert app.state.worker is worker
    assert app.state.worker is worker


def test_api_rejects_worker_with_different_job_store(tmp_path):
    first = SQLiteJobStore(str(tmp_path / "first.sqlite3"))
    second = SQLiteJobStore(str(tmp_path / "second.sqlite3"))

    class FakeWorker:
        store = second

    try:
        create_app(settings(state_dir=str(tmp_path)), job_store=first, worker=FakeWorker())
    except ValueError as exc:
        assert "same SQLiteJobStore" in str(exc)
    else:
        raise AssertionError("API and worker must share the same job store")


def _army_payload(army_id="army-one", *, children=None):
    return {
        "id": army_id,
        "name": "Research Army",
        "description": "User-defined specialists",
        "commander_agent_id": "lead",
        "agents": [
            {
                "id": "lead", "name": "Research Lead", "role": "commander",
                "objective": "Coordinate the team",
                "capability_labels": ["planning", "research"],
                "model_profile": "default",
            },
            {
                "id": "analyst", "name": "Evidence Analyst", "role": "custom-analyst",
                "objective": "Analyze supplied evidence",
                "capability_labels": ["analysis"],
                "model_profile": "default",
            },
        ],
        "child_army_ids": children or [],
        "max_concurrency": 4,
        "budget_units": 1000,
    }


def test_army_api_creates_lists_and_scopes_definitions_to_owner(tmp_path):
    from sofia_runtime.army import SQLiteArmyStore

    store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), army_store=store))
    created = client.post("/v1/armies", headers=auth(), json=_army_payload())
    assert created.status_code == 201
    assert created.json()["version"] == 1
    assert created.json()["definition"]["agents"][1]["role"] == "custom-analyst"
    assert client.get("/v1/armies", headers=auth()).json()["armies"][0]["id"] == "army-one"
    assert client.get("/v1/armies/army-one", headers=auth()).status_code == 200

    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        army_store=store,
    ))
    assert other.get("/v1/armies/army-one", headers=auth()).status_code == 404
    assert other.get("/v1/armies", headers=auth()).json()["armies"] == []


def test_army_api_requires_auth_and_rejects_forged_owner(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    assert client.post("/v1/armies", json=_army_payload()).status_code == 401
    forged = _army_payload()
    forged["owner_id"] = "attacker"
    assert client.post("/v1/armies", headers=auth(), json=forged).status_code == 422


def test_army_api_uses_optimistic_versions_and_soft_archive(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    created = client.post("/v1/armies", headers=auth(), json=_army_payload())
    assert created.status_code == 201
    updated_payload = _army_payload()
    updated_payload["name"] = "Updated Research Army"
    updated = client.put(
        "/v1/armies/army-one", headers=auth(),
        json={"expected_version": 1, "definition": updated_payload},
    )
    assert updated.status_code == 200
    assert updated.json()["version"] == 2
    stale = client.put(
        "/v1/armies/army-one", headers=auth(),
        json={"expected_version": 1, "definition": updated_payload},
    )
    assert stale.status_code == 409
    archived = client.delete(
        "/v1/armies/army-one?expected_version=2", headers=auth(),
    )
    assert archived.status_code == 200
    assert archived.json()["archived"] is True
    assert client.get("/v1/armies/army-one", headers=auth()).status_code == 404


def test_army_api_rejects_unknown_nested_army_reference(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    response = client.post(
        "/v1/armies", headers=auth(),
        json=_army_payload("parent", children=["missing-child"]),
    )
    assert response.status_code == 422


def test_opt_in_worker_is_composed_and_executes_submitted_jobs(tmp_path):
    import time

    class WorkerBrain:
        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            return FakeResult(run_id=run_id, summary=f"executed: {task}")

    app = create_app(
        settings(
            state_dir=str(tmp_path),
            worker_enabled=True,
            worker_poll_interval=0.01,
            worker_lease_seconds=3,
        ),
        gateway=object(),
        brain=WorkerBrain(),
    )
    client = TestClient(app)
    with client:
        assert app.state.worker is not None
        submitted = client.post(
            "/v1/jobs", headers=auth(), json={"task": "run background task"},
        )
        assert submitted.status_code == 202
        job_id = submitted.json()["id"]
        deadline = time.monotonic() + 2
        persisted = None
        while time.monotonic() < deadline:
            response = client.get(f"/v1/jobs/{job_id}", headers=auth())
            persisted = response.json()
            if persisted["status"] in {"completed", "failed", "cancelled"}:
                break
            time.sleep(0.01)
        assert persisted is not None
        assert persisted["status"] == "completed"
        assert persisted["result"]["summary"] == "executed: run background task"


def test_opt_in_worker_fails_readiness_without_composed_gateway(tmp_path):
    app = create_app(settings(
        state_dir=str(tmp_path), worker_enabled=True,
    ))
    response = TestClient(app).get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "durable_worker_requires_brain_and_tool_gateway" in response.json()["missing"]


def test_api_composes_project_gateway_only_from_explicit_root(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    (root / "README.md").write_text("project root", encoding="utf-8")
    app = create_app(
        settings(state_dir=str(tmp_path / "state"), tool_root=str(root)),
        brain=FakeBrain(),
    )
    assert app.state.project_runtime is not None
    assert app.state.gateway is not None
    assert {item["name"] for item in app.state.gateway.list_tools()} >= {
        "workspace.read_file", "workspace.write_file", "workspace.search", "terminal.run",
    }


def test_production_project_gateway_requires_injected_audit_sink(tmp_path):
    root = tmp_path / "project"
    root.mkdir()
    try:
        create_app(settings(
            environment="production",
            state_dir=str(tmp_path / "state"),
            tool_root=str(root),
        ), brain=FakeBrain())
    except ValueError as exc:
        assert "audit sink" in str(exc)
    else:
        raise AssertionError("Production tools must require a durable audit sink")


def test_tool_approval_api_is_authenticated_and_owner_scoped(tmp_path):
    import asyncio
    import time
    from sofia_runtime.security import ToolEffect

    root = tmp_path / "project"
    root.mkdir()
    app = create_app(
        settings(state_dir=str(tmp_path / "state"), tool_root=str(root)),
    )
    client = TestClient(app)
    store = app.state.tool_approvals

    async def scenario():
        pending_task = asyncio.create_task(store.request(
            principal_id="test-owner", tool="workspace.write_file",
            input_hash="d" * 64,
            input_preview={"path": "src/app.py", "content": "print('hello')"},
            effects=(ToolEffect.WRITE,),
        ))
        deadline = time.monotonic() + 1
        pending = []
        while time.monotonic() < deadline and not pending:
            pending = await store.list_pending("test-owner")
            await asyncio.sleep(0.01)
        assert len(pending) == 1
        request = pending[0]

        assert client.get("/v1/tool-approvals").status_code == 401
        listed = client.get("/v1/tool-approvals", headers=auth())
        assert listed.status_code == 200
        assert listed.json()["approvals"][0]["input"]["path"] == "src/app.py"

        other = TestClient(create_app(
            settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
            gateway=object(),
        ))
        assert other.post(
            f"/v1/tool-approvals/{request['id']}/decision",
            headers=auth(), json={"approve": True},
        ).status_code == 404

        decided = client.post(
            f"/v1/tool-approvals/{request['id']}/decision",
            headers=auth(), json={"approve": True},
        )
        assert decided.status_code == 200
        assert await pending_task is True

    with client:
        asyncio.run(scenario())


def test_army_execution_is_queued_owner_scoped_and_runs_through_brain(tmp_path):
    import asyncio

    from sofia_runtime.army import SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class ArmyBrain:
        def __init__(self):
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.calls.append((principal_id, run_id, task))
            return {"completed": True, "summary": "agent completed"}

    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
    brain = ArmyBrain()
    worker = DurableWorker(jobs, brain, army_store=armies, lease_seconds=9)
    client = TestClient(create_app(
        settings(state_dir=str(tmp_path)), job_store=jobs,
        army_store=armies, worker=worker, gateway=object(),
    ))
    created = client.post("/v1/armies", headers=auth(), json=_army_payload())
    assert created.status_code == 201
    queued = client.post(
        "/v1/armies/army-one/execute", headers=auth(),
        json={"task": "Research the supplied topic"},
    )
    assert queued.status_code == 202
    job_id = queued.json()["id"]
    assert queued.json()["payload"] == {"kind": "army_execution", "army_id": "army-one"}

    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        job_store=jobs, army_store=armies,
        worker=DurableWorker(jobs, brain, army_store=armies), gateway=object(),
    ))
    assert other.post(
        "/v1/armies/army-one/execute", headers=auth(),
        json={"task": "attempt access"},
    ).status_code == 404

    outcome = asyncio.run(worker.run_once())
    assert outcome["state"] == "finished"
    assert len(brain.calls) == 3
    assert all(call[0] == "test-owner" for call in brain.calls)
    assert [call[1] for call in brain.calls] == [
        f"{job_id}:army:0", f"{job_id}:army:1",
        f"{job_id}:army:supervision",
    ]
    assert "Prior agent reports" in brain.calls[1][2]
    assert "agent completed" in brain.calls[1][2]
    assert "final supervision" in brain.calls[2][2]
    assert "Team reports (bounded summaries only)" in brain.calls[2][2]
    stored = asyncio.run(jobs.get_owned(job_id, principal_id="test-owner"))
    assert stored["status"] == "completed"
    assert stored["result"]["completed"] is True
    assert stored["result"]["supervision"]["commander_agent_id"] == "lead"
    assert stored["result"]["supervision"]["result"]["summary"].startswith(
        "Universal Agent Army task:"
    )


def test_army_supervision_requests_only_bounded_allowlisted_rework(tmp_path):
    import asyncio

    from sofia_runtime.army import SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class ReworkBrain:
        def __init__(self):
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.calls.append((principal_id, run_id, task))
            if run_id.endswith(":supervision"):
                return {
                    "completed": True,
                    "summary": json.dumps({
                        "status": "partial",
                        "findings": "Analyst must add evidence.",
                        "rework_agent_ids": ["analyst", "unknown-agent", "analyst", "lead"],
                    }),
                }
            if run_id.endswith(":supervision:final"):
                return {
                    "completed": True,
                    "summary": json.dumps({
                        "status": "partial", "findings": "One bounded pass completed.",
                        "rework_agent_ids": [],
                    }),
                }
            return {"completed": True, "summary": f"completed {run_id}"}

    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
    brain = ReworkBrain()
    worker = DurableWorker(jobs, brain, army_store=armies, lease_seconds=9)
    client = TestClient(create_app(
        settings(state_dir=str(tmp_path)), job_store=jobs,
        army_store=armies, worker=worker, gateway=object(),
    ))
    assert client.post("/v1/armies", headers=auth(), json=_army_payload()).status_code == 201
    queued = client.post(
        "/v1/armies/army-one/execute", headers=auth(),
        json={"task": "Research the supplied topic"},
    )
    job_id = queued.json()["id"]
    outcome = asyncio.run(worker.run_once())

    assert outcome["state"] == "finished"
    assert [call[1] for call in brain.calls] == [
        f"{job_id}:army:0", f"{job_id}:army:1",
        f"{job_id}:army:supervision",
        f"{job_id}:army:rework:0",
        f"{job_id}:army:supervision:final",
    ]
    assert "Bounded rework" in brain.calls[3][2]
    stored = asyncio.run(jobs.get_owned(job_id, principal_id="test-owner"))
    assert stored["result"]["rework"] == {
        "max_agents": 2, "attempted": 1, "agent_ids": ["analyst"],
        "targets": [{"army_id": "army-one", "agent_id": "analyst"}],
        "single_pass": True,
    }
    assert stored["result"]["supervision"]["run_id"].endswith(":supervision:final")


def test_army_execution_endpoint_requires_worker(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), gateway=object()))
    response = client.post(
        "/v1/armies/army-one/execute", headers=auth(),
        json={"task": "run"},
    )
    assert response.status_code == 503



def test_app_composes_bubblewrap_only_when_explicitly_enabled(tmp_path, monkeypatch):
    monkeypatch.setattr("sofia_runtime.sandbox.os.geteuid", lambda: 1000)
    root = tmp_path / "project"
    root.mkdir()
    bwrap = tmp_path / "bwrap"
    prlimit = tmp_path / "prlimit"
    bwrap.write_text("placeholder", encoding="utf-8")
    prlimit.write_text("placeholder", encoding="utf-8")
    bwrap.chmod(0o755)
    prlimit.chmod(0o755)
    app = create_app(settings(
        state_dir=str(tmp_path / "state"),
        tool_root=str(root),
        sandbox_enabled=True,
        sandbox_bwrap_path=str(bwrap),
        sandbox_prlimit_path=str(prlimit),
    ))
    assert app.state.process_runner is not None
    assert app.state.gateway is not None


def test_app_refuses_sandbox_without_project_root(tmp_path):
    import pytest

    with pytest.raises(ValueError, match="SOFIA_TOOL_ROOT"):
        create_app(settings(
            state_dir=str(tmp_path / "state"),
            sandbox_enabled=True,
        ))



def test_readiness_reports_missing_sandbox_when_shell_is_enabled(tmp_path):
    from sofia_runtime.security import ExecutionPolicy

    root = tmp_path / "project"
    root.mkdir()
    app = create_app(
        settings(state_dir=str(tmp_path / "state"), tool_root=str(root)),
        tool_policy=ExecutionPolicy(allow_shell=True),
    )
    response = TestClient(app).get("/ready")
    assert response.status_code == 200
    assert "isolated_process_sandbox" in response.json()["missing"]



def test_army_performance_metrics_are_owner_scoped_and_advisory(tmp_path):
    from sofia_runtime.army_metrics import SQLiteArmyMetricsStore

    store = SQLiteArmyMetricsStore(str(tmp_path / "metrics.sqlite3"))
    asyncio.run(store.record(
        owner_id="owner-a", army_id="army-a", agent_id="analyst",
        phase="execution", status="completed", duration_ms=120,
    ))
    asyncio.run(store.record(
        owner_id="owner-a", army_id="army-a", agent_id="analyst",
        phase="rework", status="failed", duration_ms=240,
    ))
    asyncio.run(store.record(
        owner_id="owner-b", army_id="army-a", agent_id="analyst",
        phase="execution", status="completed", duration_ms=50,
    ))

    rows = asyncio.run(store.summary(owner_id="owner-a", army_id="army-a"))
    assert len(rows) == 1
    assert rows[0]["attempts"] == 2
    assert rows[0]["completed"] == 1
    assert rows[0]["failed"] == 1
    assert rows[0]["rework_attempts"] == 1
    assert rows[0]["completion_rate"] == 0.5
    assert "not a measure of semantic accuracy" in rows[0]["evidence"]
    assert asyncio.run(store.summary(owner_id="owner-b", army_id="army-a"))[0]["attempts"] == 1
    assert asyncio.run(store.summary(owner_id="owner-c", army_id="army-a")) == []


def test_army_metrics_reject_invalid_values(tmp_path):
    from sofia_runtime.army_metrics import SQLiteArmyMetricsStore

    store = SQLiteArmyMetricsStore(str(tmp_path / "metrics.sqlite3"))
    with pytest.raises(ValueError):
        asyncio.run(store.record(
            owner_id="owner", army_id="army", agent_id="agent",
            phase="permission-escalation", status="completed", duration_ms=1,
        ))
    with pytest.raises(ValueError):
        asyncio.run(store.record(
            owner_id="owner", army_id="army", agent_id="agent",
            phase="execution", status="completed", duration_ms=-1,
        ))


def test_agent_recommendations_rank_only_allowlisted_agents_without_changing_order():
    from sofia_runtime.army_metrics import build_agent_recommendations

    metrics = [
        {"agent_id": "analyst", "attempts": 5, "completion_rate": 0.8, "average_duration_ms": 300},
        {"agent_id": "lead", "attempts": 3, "completion_rate": 1.0, "average_duration_ms": 700},
        {"agent_id": "foreign-agent", "attempts": 100, "completion_rate": 1.0, "average_duration_ms": 1},
    ]
    result = build_agent_recommendations(metrics, ["lead", "analyst", "new-agent"])
    assert [item["agent_id"] for item in result["ranked"]] == ["lead", "analyst"]
    assert result["ranked"][0]["rank"] == 1
    assert result["insufficient_data"] == [{
        "agent_id": "new-agent", "attempts": 0, "minimum_attempts": 3,
        "reason": "insufficient_observations",
    }]
    assert result["advisory_only"] is True
    assert result["execution_order_changed"] is False
    assert all(item["agent_id"] != "foreign-agent" for item in result["ranked"])


def test_army_performance_endpoint_exposes_advisory_ranking_only(tmp_path):
    from sofia_runtime.army import SQLiteArmyStore
    from sofia_runtime.army_metrics import SQLiteArmyMetricsStore

    army_store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
    client = TestClient(create_app(
        settings(state_dir=str(tmp_path)), army_store=army_store,
    ))
    assert client.post("/v1/armies", headers=auth(), json=_army_payload()).status_code == 201
    metrics = SQLiteArmyMetricsStore(str(tmp_path / "armies.sqlite3"))
    for _ in range(3):
        asyncio.run(metrics.record(
            owner_id="test-owner", army_id="army-one", agent_id="analyst",
            phase="execution", status="completed", duration_ms=100,
        ))
    response = client.get("/v1/armies/army-one/performance", headers=auth())
    assert response.status_code == 200
    payload = response.json()
    assert payload["selection_policy"] == "advisory_only"
    assert payload["recommendations"]["execution_order_changed"] is False
    assert payload["recommendations"]["ranked"][0]["agent_id"] == "analyst"
    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        army_store=army_store,
    ))
    assert other.get("/v1/armies/army-one/performance", headers=auth()).status_code == 404



def test_army_capability_match_endpoint_is_authenticated_and_owner_scoped(tmp_path):
    import asyncio

    from sofia_runtime.army import SQLiteArmyStore
    from sofia_runtime.army_metrics import SQLiteArmyMetricsStore

    army_store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
    client = TestClient(create_app(
        settings(state_dir=str(tmp_path)), army_store=army_store,
    ))
    payload = _army_payload()
    payload["agents"][0]["capability_labels"] = ["research"]
    assert client.post("/v1/armies", headers=auth(), json=payload).status_code == 201
    metrics = SQLiteArmyMetricsStore(str(tmp_path / "armies.sqlite3"))
    for _ in range(3):
        asyncio.run(metrics.record(
            owner_id="test-owner", army_id="army-one", agent_id="lead",
            phase="execution", status="completed", duration_ms=90,
        ))
    matched = client.post(
        "/v1/armies/army-one/match", headers=auth(),
        json={"task_type": "research"},
    )
    assert matched.status_code == 200
    result = matched.json()
    assert result["matches"][0]["agent_id"] == "lead"
    assert result["matches"][0]["performance_tiebreaker"]["completion_rate"] == 1.0
    assert result["advisory_only"] is True
    assert result["permissions_or_approvals_bypassed"] is False
    assert client.post(
        "/v1/armies/army-one/match", json={"task_type": "research"},
    ).status_code == 401
    assert client.post(
        "/v1/armies/army-one/match", headers=auth(),
        json={"task_type": "research", "owner_id": "forged"},
    ).status_code == 422
    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        army_store=army_store,
    ))
    assert other.post(
        "/v1/armies/army-one/match", headers=auth(),
        json={"task_type": "research"},
    ).status_code == 404



def test_army_execute_endpoint_passes_bounded_allocation_request_to_job(tmp_path):
    import asyncio

    from sofia_runtime.army import SQLiteArmyStore

    army_store = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    class WorkerStub:
        def __init__(self):
            self.army_store = army_store
    client = TestClient(create_app(
        settings(state_dir=str(tmp_path)), army_store=army_store,
        job_store=jobs, worker=WorkerStub(), gateway=object(),
    ))
    payload = _army_payload()
    payload["agents"][0]["capability_labels"] = ["research"]
    assert client.post("/v1/armies", headers=auth(), json=payload).status_code == 201
    queued = client.post(
        "/v1/armies/army-one/execute", headers=auth(),
        json={"task": "Find evidence", "task_type": "research", "max_agents": 2},
    )
    assert queued.status_code == 202
    stored = asyncio.run(jobs.get_owned(queued.json()["id"], principal_id="test-owner"))
    assert stored["payload"]["allocation"] == {
        "task_type": "research", "max_agents": 2,
    }



def test_worker_executes_only_allocated_capability_agents(tmp_path):
    import asyncio

    from sofia_runtime.army import SQLiteArmyStore
    from sofia_runtime.worker import DurableWorker

    class RecordingBrain:
        def __init__(self):
            self.calls = []

        async def run(self, task, *, principal_id=None, run_id=None, cancelled=None):
            self.calls.append((run_id, task))
            return {"completed": True, "summary": "work completed"}

    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    armies = SQLiteArmyStore(str(tmp_path / "armies.sqlite3"))
    brain = RecordingBrain()
    worker = DurableWorker(jobs, brain, army_store=armies, lease_seconds=9)
    client = TestClient(create_app(
        settings(state_dir=str(tmp_path)), job_store=jobs,
        army_store=armies, worker=worker, gateway=object(),
    ))
    payload = _army_payload()
    payload["agents"].append({
        "id": "writer", "name": "Writer", "role": "writer",
        "objective": "Draft the final report",
        "capability_labels": ["writing"], "model_profile": "default",
    })
    assert client.post("/v1/armies", headers=auth(), json=payload).status_code == 201
    queued = client.post(
        "/v1/armies/army-one/execute", headers=auth(),
        json={"task": "Analyze the evidence", "task_type": "analysis", "max_agents": 2},
    )
    assert queued.status_code == 202
    result = asyncio.run(worker.run_once())
    assert result["state"] == "finished"
    assert [call[0].split(":army:")[-1] for call in brain.calls[:2]] == ["0", "1"]
    assert len(brain.calls) == 3
    stored = asyncio.run(jobs.get_owned(queued.json()["id"], principal_id="test-owner"))
    assert stored["result"]["plan"]["allocation"]["selected_agent_ids"] == ["lead", "analyst"]
    assert stored["result"]["plan"]["allocation"]["omitted_specialist_count"] == 1


def test_run_usage_api_is_authenticated_and_owner_scoped(tmp_path):
    import asyncio
    from sofia_runtime.usage import ProviderUsage, SQLiteProviderUsageLedger

    state = tmp_path / "state"
    ledger = SQLiteProviderUsageLedger(str(state / "provider-usage.sqlite3"))

    async def seed():
        await ledger.record(ProviderUsage(
            principal_id="test-owner",
            idempotency_key="provider:req-1",
            provider="provider",
            model="model",
            run_id="run-1",
            agent_id="analyst",
            input_tokens=10,
            output_tokens=5,
            total_tokens=15,
        ))
    asyncio.run(seed())

    client = TestClient(create_app(settings(state_dir=str(state))))
    assert client.get("/v1/runs/run-1/usage").status_code == 401
    response = client.get("/v1/runs/run-1/usage", headers=auth())
    assert response.status_code == 200
    payload = response.json()
    assert payload["requests"] == 1
    assert payload["agents"][0]["agent_id"] == "analyst"
    assert payload["agents"][0]["total_tokens"] == 15
    assert payload["cost_is_complete"] is False

    other = TestClient(create_app(settings(
        api_principal_id="different-owner", state_dir=str(state),
    )))
    assert other.get("/v1/runs/run-1/usage", headers=auth()).json()["requests"] == 0


def test_job_usage_api_aggregates_agent_and_provider_breakdowns_owner_scoped(tmp_path):
    import asyncio
    from sofia_runtime.usage import ProviderUsage, SQLiteProviderUsageLedger

    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    job = asyncio.run(jobs.submit(
        "run the research army", principal_id="test-owner",
        payload={"kind": "army_execution", "army_id": "army-one"},
    ))
    ledger = SQLiteProviderUsageLedger(str(tmp_path / "provider-usage.sqlite3"))

    async def seed():
        records = [
            ProviderUsage(
                principal_id="test-owner", idempotency_key="req-research",
                provider="provider-a", model="model-research",
                run_id=f"{job['id']}:army:0", agent_id="researcher",
                input_tokens=100, output_tokens=20, total_tokens=120,
                cost_amount="0.01", cost_currency="USD",
            ),
            ProviderUsage(
                principal_id="test-owner", idempotency_key="req-writer",
                provider="provider-b", model="model-writing",
                run_id=f"{job['id']}:army:1", agent_id="writer",
                input_tokens=50, output_tokens=25, total_tokens=75,
                cost_amount="0.02", cost_currency="USD",
            ),
            ProviderUsage(
                principal_id="test-owner", idempotency_key="req-supervisor",
                provider="provider-a", model="model-research",
                run_id=f"{job['id']}:army:supervision", agent_id="commander",
                input_tokens=30, output_tokens=10, total_tokens=40,
            ),
        ]
        for record in records:
            assert await ledger.record(record)

    asyncio.run(seed())
    client = TestClient(create_app(
        settings(state_dir=str(tmp_path)), job_store=jobs,
    ))
    assert client.get(f"/v1/jobs/{job['id']}/usage").status_code == 401
    response = client.get(f"/v1/jobs/{job['id']}/usage", headers=auth())
    assert response.status_code == 200
    payload = response.json()
    assert payload["requests"] == 3
    assert payload["run_count"] == 3
    assert {item["agent_id"] for item in payload["agents"]} == {
        "researcher", "writer", "commander",
    }
    assert {item["model"] for item in payload["provider_models"]} == {
        "model-research", "model-writing",
    }
    assert payload["reported_costs_by_currency"] == [
        {"currency": "USD", "amount": "0.03"}
    ]
    assert payload["cost_is_complete"] is False

    other = TestClient(create_app(settings(
        api_principal_id="other-owner", state_dir=str(tmp_path / "other"),
    ), job_store=jobs))
    assert other.get(
        f"/v1/jobs/{job['id']}/usage", headers=auth(),
    ).status_code == 404


def test_budget_api_is_authenticated_and_owner_scoped(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    assert client.get("/v1/budget").status_code == 401
    initial = client.get("/v1/budget", headers=auth())
    assert initial.status_code == 200
    assert initial.json()["configured"] is False

    configured = client.put(
        "/v1/budget", headers=auth(),
        json={"window_seconds": 3600, "max_requests": 5, "max_tokens": 1000},
    )
    assert configured.status_code == 200
    assert configured.json()["max_requests"] == 5
    assert configured.json()["max_tokens"] == 1000
    assert client.get("/v1/budget", headers=auth()).json()["remaining_tokens"] == 1000
    pending = client.get("/v1/budget/reservations", headers=auth())
    assert pending.status_code == 200
    assert pending.json() == {"reservations": [], "automatic_expiry": False}
    assert client.get("/v1/budget/reservations").status_code == 401

    other = TestClient(create_app(settings(
        api_principal_id="different-owner", state_dir=str(tmp_path),
    )))
    assert other.get("/v1/budget", headers=auth()).json()["configured"] is False
    assert other.put(
        "/v1/budget", headers=auth(),
        json={"window_seconds": 60, "max_requests": -1, "max_tokens": 10},
    ).status_code == 422



def test_army_api_accepts_agent_workflow_dependencies(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path))))
    payload = _army_payload()
    payload["agents"][1]["depends_on_agent_ids"] = ["lead"]
    response = client.post("/v1/armies", headers=auth(), json=payload)
    assert response.status_code == 201
    assert response.json()["definition"]["agents"][1]["depends_on_agent_ids"] == ["lead"]



def test_job_reconciliation_resume_api_is_authenticated_owner_scoped_and_explicit(tmp_path):
    import asyncio

    jobs = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))

    async def prepare():
        job = await jobs.submit("interrupted", principal_id="test-owner")
        assert await jobs.claim(job["id"], worker_id="worker", lease_seconds=0.2)
        await asyncio.sleep(0.25)
        assert await jobs.claim_next(worker_id="sweeper", lease_seconds=60) is None
        assert (await jobs.get(job["id"]))["status"] == "failed"
        return job

    job = asyncio.run(prepare())
    client = TestClient(create_app(
        settings(state_dir=str(tmp_path)), job_store=jobs,
    ))
    path = f"/v1/jobs/{job['id']}/reconcile"
    payload = {
        "confirmed_no_side_effect": True,
        "reconciliation_note": "Reviewed external systems; no side effects occurred",
    }
    assert client.post(path, json=payload).status_code == 401
    denied = client.post(
        path, headers=auth(),
        json={**payload, "confirmed_no_side_effect": False},
    )
    assert denied.status_code == 422
    resumed = client.post(path, headers=auth(), json=payload)
    assert resumed.status_code == 200
    assert resumed.json()["status"] == "queued"
    assert resumed.json()["reconciled_by"] == "test-owner"

    other = TestClient(create_app(settings(
        api_principal_id="other-owner", state_dir=str(tmp_path / "other"),
    ), job_store=jobs))
    assert other.post(path, headers=auth(), json=payload).status_code == 404



def test_job_attempt_history_api_is_owner_scoped_and_reports_retries(tmp_path):
    import asyncio
    from sofia_runtime.jobs import SafeRetryableJobError

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    job = asyncio.run(store.submit("retry task", principal_id="test-owner"))
    claim = asyncio.run(store.claim(job["id"], worker_id="worker-1", lease_seconds=60))
    assert claim is not None
    assert asyncio.run(store.finish(
        job["id"], worker_id="worker-1", error="safe pre-dispatch",
        failure_class="retryable",
    ))
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), job_store=store))
    response = client.get(f"/v1/jobs/{job['id']}/attempts", headers=auth())
    assert response.status_code == 200
    attempts = response.json()["attempts"]
    assert [item["event"] for item in attempts] == ["started", "retry_scheduled"]
    assert attempts[-1]["failure_class"] == "retryable"
    assert client.get(f"/v1/jobs/{job['id']}/attempts").status_code == 401
    other = TestClient(create_app(settings(
        api_principal_id="other-owner", state_dir=str(tmp_path / "other"),
    ), job_store=store))
    assert other.get(f"/v1/jobs/{job['id']}/attempts", headers=auth()).status_code == 404
