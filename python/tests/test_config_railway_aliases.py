"""Regression tests for Railway's established Python runtime variable names."""
from sofia_runtime.config import Settings


def test_existing_railway_variable_names_configure_python_runtime(monkeypatch):
    values = {
        "SOFIA_API_KEY": "api-secret",
        "SOFIA_BASE_URL": "https://gateway.example/v1",
        "SOFIA_PROVIDER_API_KEY": "provider-secret",
        "SOFIA_MODEL": "openai-compatible/test-model",
    }
    for key, value in values.items():
        monkeypatch.setenv(key, value)

    settings = Settings(_env_file=None)

    assert settings.api_bearer_token.get_secret_value() == "api-secret"
    assert settings.model_base_url == "https://gateway.example/v1"
    assert settings.model_api_key.get_secret_value() == "provider-secret"
    assert settings.model_name == "openai-compatible/test-model"
    assert settings.model_is_configured is True


def test_canonical_python_variable_names_take_precedence(monkeypatch):
    values = {
        "SOFIA_API_BEARER_TOKEN": "canonical-api",
        "SOFIA_API_KEY": "legacy-api",
        "SOFIA_MODEL_BASE_URL": "https://canonical.example/v1",
        "SOFIA_BASE_URL": "https://legacy.example/v1",
        "SOFIA_MODEL_API_KEY": "canonical-provider",
        "SOFIA_PROVIDER_API_KEY": "legacy-provider",
        "SOFIA_MODEL_NAME": "canonical-model",
        "SOFIA_MODEL": "legacy-model",
    }
    for key, value in values.items():
        monkeypatch.setenv(key, value)

    settings = Settings(_env_file=None)

    assert settings.api_bearer_token.get_secret_value() == "canonical-api"
    assert settings.model_base_url == "https://canonical.example/v1"
    assert settings.model_api_key.get_secret_value() == "canonical-provider"
    assert settings.model_name == "canonical-model"
