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
