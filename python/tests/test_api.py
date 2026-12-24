from dataclasses import dataclass

from fastapi.testclient import TestClient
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


def test_durable_job_api_idempotency_is_owner_scoped_and_conflicts_on_payload_change(tmp_path):
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), job_store=store))
    first = client.post(
        "/v1/jobs", headers=auth(),
        json={"task": "run an audit", "idempotency_key": "audit-001"},
    )
    duplicate = client.post(
        "/v1/jobs", headers=auth(),
        json={"task": "run an audit", "idempotency_key": "audit-001"},
    )
    assert first.status_code == duplicate.status_code == 202
    assert first.json()["id"] == duplicate.json()["id"]

    conflict = client.post(
        "/v1/jobs", headers=auth(),
        json={"task": "different task", "idempotency_key": "audit-001"},
    )
    assert conflict.status_code == 409

    blank_key = client.post(
        "/v1/jobs", headers=auth(),
        json={"task": "ignored", "idempotency_key": "   "},
    )
    assert blank_key.status_code == 422

    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        job_store=store,
    ))
    separate_owner = other.post(
        "/v1/jobs", headers=auth(),
        json={"task": "run an audit", "idempotency_key": "audit-001"},
    )
    assert separate_owner.status_code == 202
    assert separate_owner.json()["id"] != first.json()["id"]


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
    assert queued.json()["payload"] == {
        "kind": "army_execution", "army_id": "army-one",
        "scheduler_max_concurrency": 3, "scheduler_budget_units": 5000,
        "scheduler_army_limits": {"army-one": {
            "max_concurrency": 3, "budget_units": 5000, "depth": 0,
        }},
        "army_definition_version": 1,
    }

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
    assert len(brain.calls) == 2
    assert all(call[0] == "test-owner" for call in brain.calls)
    assert [call[1] for call in brain.calls] == [
        f"{job_id}:army:0", f"{job_id}:army:1",
    ]
    assert "Prior agent reports" in brain.calls[1][2]
    assert "agent completed" in brain.calls[1][2]
    stored = asyncio.run(jobs.get_owned(job_id, principal_id="test-owner"))
    assert stored["status"] == "completed"
    assert stored["result"]["completed"] is True


def test_army_execution_endpoint_requires_worker(tmp_path):
    client = TestClient(create_app(settings(state_dir=str(tmp_path)), gateway=object()))
    response = client.post(
        "/v1/armies/army-one/execute", headers=auth(),
        json={"task": "run"},
    )
    assert response.status_code == 503



def test_job_reconciliation_endpoint_is_owner_authenticated_and_requires_explicit_confirmation(tmp_path):
    import asyncio

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    job = asyncio.run(store.submit(
        "resume army", principal_id="test-owner",
        payload={"kind": "army_execution", "army_id": "army-a"},
    ))
    assert asyncio.run(store.claim(job["id"], worker_id="old-worker", lease_seconds=30))
    assert asyncio.run(store.checkpoint_step_started(
        job["id"], worker_id="old-worker", army_id="army-a", step_id="army-a:lead",
    ))
    import time
    with store._connect() as db:
        db.execute(
            "UPDATE sofia_jobs SET lease_expires_at=? WHERE id=?",
            (time.time() - 1, job["id"]),
        )
    assert asyncio.run(store.claim_next(worker_id="reaper", lease_seconds=30)) is None

    client = TestClient(create_app(settings(state_dir=str(tmp_path)), job_store=store))
    endpoint = f"/v1/jobs/{job['id']}/reconcile"
    body = {
        "confirmed_no_side_effect": True,
        "reconciliation_note": "Verified no external side effects occurred",
    }
    assert client.post(endpoint, json=body).status_code == 401
    assert client.post(endpoint, headers=auth(), json={
        **body, "confirmed_no_side_effect": False,
    }).status_code == 409

    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        job_store=store,
    ))
    assert other.post(endpoint, headers=auth(), json=body).status_code == 404

    resumed = client.post(endpoint, headers=auth(), json=body)
    assert resumed.status_code == 200
    assert resumed.json()["status"] == "queued"
    assert resumed.json()["checkpoint"]["reconciliation_history"][-1]["principal_id"] == "test-owner"


def test_job_recovery_inspection_is_owner_scoped_sanitized_and_read_only(tmp_path):
    import asyncio
    import time

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    job = asyncio.run(store.submit(
        "private task text must not leak", principal_id="test-owner",
        payload={"kind": "army_execution", "army_id": "army-a", "secret": "payload-secret"},
    ))
    assert asyncio.run(store.claim(job["id"], worker_id="old-worker", lease_seconds=30))
    assert asyncio.run(store.checkpoint_step_started(
        job["id"], worker_id="old-worker", army_id="army-a", step_id="army-a:lead",
    ))
    assert asyncio.run(store.checkpoint_step_completed(
        job["id"], worker_id="old-worker", army_id="army-a",
        step_id="army-a:lead", summary="Commander finished safely", completed=True,
    ))
    assert asyncio.run(store.checkpoint_step_started(
        job["id"], worker_id="old-worker", army_id="army-a", step_id="army-a:analyst",
    ))
    with store._connect() as db:
        db.execute(
            "UPDATE sofia_jobs SET lease_expires_at=? WHERE id=?",
            (time.time() - 1, job["id"]),
        )
    assert asyncio.run(store.claim_next(worker_id="reaper", lease_seconds=30)) is None

    client = TestClient(create_app(settings(state_dir=str(tmp_path)), job_store=store))
    endpoint = f"/v1/jobs/{job['id']}/recovery"
    assert client.get(endpoint).status_code == 401
    before = asyncio.run(store.get_owned(job["id"], principal_id="test-owner"))
    response = client.get(endpoint, headers=auth())
    assert response.status_code == 200
    view = response.json()
    assert view["classification"] == "needs_reconciliation"
    assert view["eligible_for_requeue"] is True
    assert view["completed_steps"] == [{
        "step_id": "army-a:lead",
        "state": "completed",
        "summary": "Commander finished safely",
    }]
    assert view["uncertain_steps"] == ["army-a:analyst"]
    assert "private task text" not in response.text
    assert "payload-secret" not in response.text
    assert "secret" not in response.text

    other = TestClient(create_app(
        settings(api_principal_id="other-owner", state_dir=str(tmp_path / "other")),
        job_store=store,
    ))
    assert other.get(endpoint, headers=auth()).status_code == 404
    after = asyncio.run(store.get_owned(job["id"], principal_id="test-owner"))
    assert after["status"] == before["status"] == "failed"
    assert after["checkpoint"] == before["checkpoint"]


def test_recovery_view_lists_not_started_agent_steps(tmp_path):
    import asyncio
    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    job = asyncio.run(store.submit(
        "inspect team", principal_id="test-owner",
        payload={"kind": "army_execution", "army_id": "army-a"},
    ))
    assert asyncio.run(store.claim(job["id"], worker_id="worker-a", lease_seconds=30))
    roster = [
        {"step_id": "army-a:lead", "army_id": "army-a", "agent_id": "lead",
         "name": "Lead", "role": "commander"},
        {"step_id": "army-a:analyst", "army_id": "army-a", "agent_id": "analyst",
         "name": "Analyst", "role": "analyst"},
    ]
    assert asyncio.run(store.checkpoint_execution_plan(
        job["id"], worker_id="worker-a", army_id="army-a", planned_steps=roster,
    ))
    view = asyncio.run(store.recovery_view(job["id"], principal_id="test-owner"))
    assert [step["state"] for step in view["agent_steps"]] == ["not_started", "not_started"]
    assert [step["agent_id"] for step in view["agent_steps"]] == ["lead", "analyst"]

