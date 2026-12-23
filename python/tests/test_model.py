import pytest
from pydantic import SecretStr

from sofia_runtime.config import Settings
from sofia_runtime.model import create_planner


def test_model_settings_are_secret_and_create_planner() -> None:
    settings = Settings(
        model_base_url="https://api.example.test/v1",
        model_api_key=SecretStr("test-secret"),
        model_name="test-model",
    )
    assert settings.model_is_configured
    assert "test-secret" not in repr(settings.model_api_key)
    assert create_planner(settings)


def test_model_factory_fails_closed_when_provider_is_missing() -> None:
    with pytest.raises(RuntimeError, match="not configured"):
        create_planner(Settings())


def test_model_factory_rejects_unknown_provider() -> None:
    settings = Settings(
        model_provider="unknown",
        model_base_url="https://api.example.test/v1",
        model_api_key=SecretStr("secret"),
        model_name="model",
    )
    with pytest.raises(ValueError, match="Unsupported model provider"):
        create_planner(settings)
