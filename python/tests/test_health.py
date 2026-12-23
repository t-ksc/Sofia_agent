from fastapi.testclient import TestClient

from sofia_runtime.app import app


def test_health_reports_python_scaffold() -> None:
    response = TestClient(app).get("/health")
    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "runtime": "python",
        "migration": "scaffold-only",
    }
