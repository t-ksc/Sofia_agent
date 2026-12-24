from sofia_runtime.config import Settings


def test_established_railway_environment_names_configure_python_runtime(monkeypatch):
    monkeypatch.setenv("SOFIA_API_KEY", "api-secret")
    monkeypatch.setenv("SOFIA_BASE_URL", "https://gateway.example/v1")
    monkeypatch.setenv("SOFIA_PROVIDER_API_KEY", "provider-secret")
    monkeypatch.setenv("SOFIA_MODEL", "openai-compatible/test-model")

    settings = Settings(_env_file=None)

    assert settings.api_bearer_token.get_secret_value() == "api-secret"
    assert settings.model_base_url == "https://gateway.example/v1"
    assert settings.model_api_key.get_secret_value() == "provider-secret"
    assert settings.model_name == "openai-compatible/test-model"
    assert settings.model_is_configured


def test_canonical_python_environment_names_take_precedence(monkeypatch):
    monkeypatch.setenv("SOFIA_API_BEARER_TOKEN", "canonical-api")
    monkeypatch.setenv("SOFIA_API_KEY", "legacy-api")
    monkeypatch.setenv("SOFIA_MODEL_BASE_URL", "https://canonical.example/v1")
    monkeypatch.setenv("SOFIA_BASE_URL", "https://legacy.example/v1")
    monkeypatch.setenv("SOFIA_MODEL_API_KEY", "canonical-provider")
    monkeypatch.setenv("SOFIA_PROVIDER_API_KEY", "legacy-provider")
    monkeypatch.setenv("SOFIA_MODEL_NAME", "canonical-model")
    monkeypatch.setenv("SOFIA_MODEL", "legacy-model")

    settings = Settings(_env_file=None)

    assert settings.api_bearer_token.get_secret_value() == "canonical-api"
    assert settings.model_base_url == "https://canonical.example/v1"
    assert settings.model_api_key.get_secret_value() == "canonical-provider"
    assert settings.model_name == "canonical-model"
