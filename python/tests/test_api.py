from dataclasses import dataclass

from fastapi.testclient import TestClient
from pydantic import SecretStr

from sofia_runtime.app import create_app
from sofia_runtime.config import Settings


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


def test_health_and_readiness_are_distinct():
    app = create_app(Settings())
    client = TestClient(app)
    assert client.get("/health").status_code == 200
    response = client.get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "SOFIA_API_BEARER_TOKEN" in response.json()["missing"]


def test_run_requires_configured_bearer_token():
    app = create_app(settings(), brain=FakeBrain())
    client = TestClient(app)
    assert client.post("/v1/runs", json={"task": "hello"}).status_code == 401
    assert client.post(
        "/v1/runs", headers={"Authorization": "Bearer wrong"},
        json={"task": "hello"},
    ).status_code == 401


def test_run_uses_injected_brain_and_configured_principal():
    brain = FakeBrain()
    app = create_app(settings(), gateway=object(), brain=brain)
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers={"Authorization": "Bearer test-token"},
        json={"task": "check runtime"},
    )
    assert response.status_code == 200
    assert response.json()["summary"] == "check runtime"
    assert brain.principal_id == "test-owner"


def test_run_rejects_extra_request_fields():
    app = create_app(settings(), brain=FakeBrain())
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers={"Authorization": "Bearer test-token"},
        json={"task": "hello", "principal_id": "attacker"},
    )
    assert response.status_code == 422


def test_run_fails_closed_when_token_is_not_configured():
    app = create_app(Settings(), brain=FakeBrain())
    client = TestClient(app)
    response = client.post(
        "/v1/runs", headers={"Authorization": "Bearer anything"},
        json={"task": "hello"},
    )
    assert response.status_code == 503

def test_readiness_requires_explicit_tool_gateway_even_with_injected_brain():
    app = create_app(settings(), brain=FakeBrain())
    response = TestClient(app).get("/ready")
    assert response.status_code == 200
    assert response.json()["ready"] is False
    assert "tool_gateway" in response.json()["missing"]


def test_run_fails_closed_without_gateway_even_if_brain_is_injected():
    app = create_app(settings(), brain=FakeBrain())
    response = TestClient(app).post(
        "/v1/runs", headers={"Authorization": "Bearer test-token"},
        json={"task": "must not execute"},
    )
    assert response.status_code == 503


def test_capability_api_grant_revoke_and_live_policy_refresh(tmp_path):
    from sofia_runtime.capabilities import CapabilityGrant, CapabilityPolicy, Decision, Effect

    class Gateway:
        capability_policy_provider = None

    gateway = Gateway()
    owner_policy = CapabilityPolicy((CapabilityGrant(
        "test-owner", "repo.read", frozenset({"repo-a"}),
        frozenset({Effect.READ}),
    ),))
    app = create_app(
        settings(state_dir=str(tmp_path)), gateway=gateway,
        brain=FakeBrain(), owner_capability_policy=owner_policy,
    )
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}

    created = client.post(
        "/v1/capabilities/grants", headers=headers,
        json={
            "principal_id": "agent-research",
            "capability": "repo.read",
            "scopes": ["repo-a"],
            "effects": ["read"],
        },
    )
    assert created.status_code == 200
    grant_id = created.json()["grant_ids"][0]

    import asyncio
    policy = asyncio.run(gateway.capability_policy_provider())
    assert policy.authorize(
        principal_id="agent-research", capability="repo.read",
        scope="repo-a", effect=Effect.READ,
    ).decision is Decision.ALLOW

    revoked = client.delete(f"/v1/capabilities/grants/{grant_id}", headers=headers)
    assert revoked.status_code == 200
    refreshed = asyncio.run(gateway.capability_policy_provider())
    assert refreshed.authorize(
        principal_id="agent-research", capability="repo.read",
        scope="repo-a", effect=Effect.READ,
    ).decision is Decision.DENY

    audit = client.get("/v1/capabilities/audit", headers=headers)
    assert audit.status_code == 200
    assert [entry["action"] for entry in audit.json()["entries"]] == ["revoke", "grant"]


def test_capability_api_fails_closed_without_trusted_owner_policy(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), gateway=object(), brain=FakeBrain())
    response = TestClient(app).post(
        "/v1/capabilities/grants",
        headers={"Authorization": "Bearer test-token"},
        json={
            "principal_id": "agent",
            "capability": "repo.read",
            "scopes": ["repo-a"],
            "effects": ["read"],
        },
    )
    assert response.status_code == 503


def test_agent_identity_api_register_list_pause_and_revoke(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}

    created = client.post(
        "/v1/agents", headers=headers,
        json={"agent_id": "agent-research", "role": "researcher"},
    )
    assert created.status_code == 200
    assert created.json()["status"] == "active"
    assert client.post(
        "/v1/agents", headers=headers,
        json={"agent_id": "agent-research", "role": "researcher"},
    ).status_code == 409
    assert client.get("/v1/agents", headers=headers).json()["agents"][0]["agent_id"] == "agent-research"

    paused = client.patch(
        "/v1/agents/agent-research/status", headers=headers,
        json={"status": "paused"},
    )
    assert paused.status_code == 200
    revoked = client.patch(
        "/v1/agents/agent-research/status", headers=headers,
        json={"status": "revoked"},
    )
    assert revoked.status_code == 200
    assert client.patch(
        "/v1/agents/agent-research/status", headers=headers,
        json={"status": "active"},
    ).status_code == 404
    assert client.get("/v1/agents").status_code == 401


def test_agent_team_api_creates_hierarchy_and_reports_progress(tmp_path):
    from sofia_runtime.army import AgentArmy
    from sofia_runtime.jobs import SQLiteJobStore

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    army = AgentArmy(store)
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain(), agent_army=army)
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}

    created = client.post(
        "/v1/teams", headers=headers,
        json={
            "agents": [
                {"agent_id": "lead", "role": "Coordinator"},
                {"agent_id": "researcher", "role": "Researcher", "parent_agent_id": "lead"},
            ],
            "tasks": [
                {"agent_id": "researcher", "task": "Research the codebase"},
            ],
        },
    )
    assert created.status_code == 200
    team_id = created.json()["team_id"]
    status = client.get(f"/v1/teams/{team_id}", headers=headers)
    assert status.status_code == 200
    assert status.json()["status"] == "running"
    assert status.json()["progress"]["total"] == 1
    assert {member["agent_id"] for member in status.json()["members"]} == {"lead", "researcher"}


def test_agent_team_api_requires_configured_army(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    response = TestClient(app).post(
        "/v1/teams",
        headers={"Authorization": "Bearer test-token"},
        json={
            "agents": [{"agent_id": "lead", "role": "Coordinator"}],
            "tasks": [{"agent_id": "lead", "task": "Do work"}],
        },
    )
    assert response.status_code == 503



def test_agent_team_api_supports_automatic_role_and_label_based_assignment(tmp_path):
    import asyncio
    from sofia_runtime.army import AgentArmy
    from sofia_runtime.jobs import SQLiteJobStore

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    army = AgentArmy(store)
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain(), agent_army=army)
    client = TestClient(app)
    response = client.post(
        "/v1/teams",
        headers={"Authorization": "Bearer test-token"},
        json={
            "agents": [
                {"agent_id": "lead", "role": "Coordinator", "labels": ["general"]},
                {
                    "agent_id": "python-worker",
                    "role": "Developer",
                    "parent_agent_id": "lead",
                    "labels": ["python", "coding"],
                },
            ],
            "tasks": [{
                "task": "Implement Python module",
                "preferred_role": "Developer",
                "required_labels": ["python"],
                "max_agent_load": 4,
            }],
        },
    )
    assert response.status_code == 200
    jobs = asyncio.run(store.list(principal_id="test-owner", limit=10))
    assert len(jobs) == 1
    assert jobs[0]["execution_principal_id"] == "python-worker"



def test_recovery_advice_api_is_owner_scoped_read_only_and_conservative(tmp_path):
    import asyncio
    from sofia_runtime.army import AgentArmy
    from sofia_runtime.jobs import SQLiteJobStore

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    army = AgentArmy(store)
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain(), agent_army=army)
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}

    job = asyncio.run(store.submit(
        "retry this safely", principal_id="test-owner", retry_safe=True,
    ))
    claimed = asyncio.run(store.claim_next(worker_id="worker-1"))
    assert claimed["id"] == job["id"]
    assert asyncio.run(store.finish(
        job["id"], worker_id="worker-1", error="service temporarily unavailable",
    ))

    response = client.post(
        f"/v1/jobs/{job['id']}/recovery-advice",
        headers=headers,
        json={"effect_state": "none_confirmed"},
    )
    assert response.status_code == 200
    proposal = response.json()
    assert proposal["action"] == "retry_same_agent"
    assert proposal["requires_owner_approval"] is True
    assert proposal["safe_to_execute_automatically"] is False
    assert asyncio.run(store.get(job["id"]))["status"] == "failed"

    assert client.post(
        f"/v1/jobs/{job['id']}/recovery-advice",
        headers=headers,
        json={"effect_state": "none_confirmed", "principal_id": "other-owner"},
    ).status_code == 422
    assert client.post(
        f"/v1/jobs/{job['id']}/recovery-advice",
        headers=headers,
        json={"effect_state": "made_up"},
    ).status_code == 422

    other = asyncio.run(store.submit(
        "private job", principal_id="different-owner", retry_safe=True,
    ))
    assert client.post(
        f"/v1/jobs/{other['id']}/recovery-advice",
        headers=headers,
        json={"effect_state": "none_confirmed"},
    ).status_code == 404


def test_recovery_advice_api_requires_durable_job_store(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    response = TestClient(app).post(
        "/v1/jobs/job-id/recovery-advice",
        headers={"Authorization": "Bearer test-token"},
        json={},
    )
    assert response.status_code == 503



def test_supervisor_api_reports_owner_agents_without_mutating_lifecycle(tmp_path):
    import asyncio
    from sofia_runtime.army import AgentArmy
    from sofia_runtime.jobs import SQLiteJobStore

    army = AgentArmy(SQLiteJobStore(str(tmp_path / "jobs.sqlite3")))
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain(), agent_army=army)
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}
    assert client.post(
        "/v1/agents", headers=headers,
        json={"agent_id": "agent-a", "role": "Researcher"},
    ).status_code == 200

    response = client.get("/v1/supervisor/agents", headers=headers)
    assert response.status_code == 200
    report = response.json()
    assert report["scanned"] == 1
    assert report["agents"][0]["agent_id"] == "agent-a"
    assert report["agents"][0]["health"] == "not_seen"
    assert report["automatic_restart"] is False
    stored = asyncio.run(army.agent_directory.get(
        owner_principal_id="test-owner", agent_id="agent-a",
    ))
    assert stored["status"] == "active"


def test_supervisor_api_reports_expired_worker_lease_as_uncertain(tmp_path):
    import asyncio
    import time
    from sofia_runtime.army import AgentArmy
    from sofia_runtime.jobs import SQLiteJobStore

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    army = AgentArmy(store)
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain(), agent_army=army)
    client = TestClient(app)
    headers = {"Authorization": "Bearer test-token"}
    job = asyncio.run(store.submit("uncertain work", principal_id="test-owner"))
    claimed = asyncio.run(store.claim_next(worker_id="worker-gone", lease_seconds=0.01))
    assert claimed["id"] == job["id"]
    time.sleep(0.03)
    assert asyncio.run(store.claim_next(worker_id="other-worker")) is None

    response = client.get("/v1/supervisor/jobs", headers=headers)
    assert response.status_code == 200
    report = response.json()
    assert report["scanned"] == 1
    assert report["uncertain_jobs"][0]["job_id"] == job["id"]
    assert report["recovery_requires_owner_confirmation"] is True
    assert asyncio.run(store.get(job["id"]))["status"] == "failed"


def test_supervisor_api_requires_auth_and_configured_army(tmp_path):
    app = create_app(settings(state_dir=str(tmp_path)), brain=FakeBrain())
    client = TestClient(app)
    assert client.get("/v1/supervisor/jobs").status_code == 401
    assert client.get(
        "/v1/supervisor/agents",
        headers={"Authorization": "Bearer test-token"},
    ).status_code == 503
