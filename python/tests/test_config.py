from sofia_runtime.config import Settings


def _clear_canonical_env(monkeypatch):
    for name in (
        "SOFIA_API_BEARER_TOKEN",
        "SOFIA_MODEL_BASE_URL",
        "SOFIA_MODEL_API_KEY",
        "SOFIA_MODEL_NAME",
    ):
        monkeypatch.delenv(name, raising=False)


def test_legacy_railway_variables_configure_python_runtime(monkeypatch):
    _clear_canonical_env(monkeypatch)
    monkeypatch.setenv("SOFIA_API_KEY", "legacy-client-token")
    monkeypatch.setenv("SOFIA_BASE_URL", "https://model.example.test/v1")
    monkeypatch.setenv("SOFIA_PROVIDER_API_KEY", "provider-secret")
    monkeypatch.setenv("SOFIA_MODEL", "legacy-model")

    settings = Settings()

    assert settings.api_bearer_token.get_secret_value() == "legacy-client-token"
    assert settings.model_base_url == "https://model.example.test/v1"
    assert settings.model_api_key.get_secret_value() == "provider-secret"
    assert settings.model_name == "legacy-model"


def test_canonical_python_variables_take_precedence_over_legacy_aliases(monkeypatch):
    monkeypatch.setenv("SOFIA_API_BEARER_TOKEN", "canonical-client-token")
    monkeypatch.setenv("SOFIA_API_KEY", "legacy-client-token")
    monkeypatch.setenv("SOFIA_MODEL_BASE_URL", "https://canonical.example.test/v1")
    monkeypatch.setenv("SOFIA_BASE_URL", "https://legacy.example.test/v1")
    monkeypatch.setenv("SOFIA_MODEL_API_KEY", "canonical-provider-secret")
    monkeypatch.setenv("SOFIA_PROVIDER_API_KEY", "legacy-provider-secret")
    monkeypatch.setenv("SOFIA_MODEL_NAME", "canonical-model")
    monkeypatch.setenv("SOFIA_MODEL", "legacy-model")

    settings = Settings()

    assert settings.api_bearer_token.get_secret_value() == "canonical-client-token"
    assert settings.model_base_url == "https://canonical.example.test/v1"
    assert settings.model_api_key.get_secret_value() == "canonical-provider-secret"
    assert settings.model_name == "canonical-model"


def test_api_key_is_not_used_as_model_provider_credential(monkeypatch):
    _clear_canonical_env(monkeypatch)
    monkeypatch.setenv("SOFIA_API_KEY", "client-token-only")
    monkeypatch.delenv("SOFIA_PROVIDER_API_KEY", raising=False)
    monkeypatch.delenv("SOFIA_MODEL_API_KEY", raising=False)
    monkeypatch.setenv("SOFIA_BASE_URL", "https://model.example.test/v1")
    monkeypatch.setenv("SOFIA_MODEL", "legacy-model")

    settings = Settings()

    assert settings.api_bearer_token.get_secret_value() == "client-token-only"
    assert settings.model_api_key.get_secret_value() == ""
    assert settings.model_is_configured is False


def test_secret_values_are_not_rendered_in_settings_repr(monkeypatch):
    _clear_canonical_env(monkeypatch)
    monkeypatch.setenv("SOFIA_API_KEY", "client-token-secret")
    monkeypatch.setenv("SOFIA_PROVIDER_API_KEY", "provider-secret")

    settings = Settings()

    assert "client-token-secret" not in repr(settings)
    assert "provider-secret" not in repr(settings)
