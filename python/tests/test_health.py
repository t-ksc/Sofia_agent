from fastapi.testclient import TestClient

from sofia_runtime.app import app


def test_health_reports_python_runtime() -> None:
    response = TestClient(app).get("/health")
    assert response.status_code == 200
    assert response.json() == {
        "status": "ok",
        "runtime": "python",
        "migration": "in-progress",
    }


def test_root_identifies_python_service() -> None:
    response = TestClient(app).get("/")
    assert response.status_code == 200
    assert response.json() == {"service": "Sofia Agent", "runtime": "python"}
