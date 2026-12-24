import pytest
from pydantic import SecretStr

from sofia_runtime.brain import BrainLimits
from sofia_runtime.config import Settings
from sofia_runtime.model import create_brain, create_brain_resolver, create_planner
from sofia_runtime.security import ExecutionPolicy
from sofia_runtime.tools import RegistryToolGateway, ToolRegistry


def configured_settings() -> Settings:
    return Settings(
        model_base_url="https://api.example.test/v1",
        model_api_key=SecretStr("test-secret"),
        model_name="test-model",
    )


def test_model_settings_are_secret_and_create_planner() -> None:
    settings = configured_settings()
    assert settings.model_is_configured
    assert "test-secret" not in repr(settings.model_api_key)
    assert create_planner(settings)


def test_model_factory_fails_closed_when_provider_is_missing() -> None:
    with pytest.raises(RuntimeError, match="not configured"):
        create_planner(Settings())


def test_model_factory_rejects_unknown_provider() -> None:
    settings = configured_settings()
    settings.model_provider = "unknown"
    with pytest.raises(ValueError, match="Unsupported model provider"):
        create_planner(settings)


def test_create_brain_wires_planner_gateway_and_limits() -> None:
    settings = configured_settings()
    gateway = RegistryToolGateway(registry=ToolRegistry([]), policy=ExecutionPolicy())
    limits = BrainLimits(max_steps=3, max_tool_calls=5, timeout_seconds=10)
    brain = create_brain(settings, gateway, limits=limits)
    assert brain.gateway is gateway
    assert brain.limits is limits
    assert brain.planner.provider.config.model == "test-model"


def test_create_brain_does_not_bypass_missing_model_configuration() -> None:
    gateway = RegistryToolGateway(registry=ToolRegistry([]), policy=ExecutionPolicy())
    with pytest.raises(RuntimeError, match="not configured"):
        create_brain(Settings(), gateway)



def test_model_profile_resolver_uses_server_allowlist_and_shared_gateway() -> None:
    gateway = RegistryToolGateway(registry=ToolRegistry([]), policy=ExecutionPolicy())
    default_brain = create_brain(configured_settings(), gateway)
    research_settings = configured_settings()
    research_settings.model_name = "research-model"
    resolver = create_brain_resolver(
        default_brain, {"research": research_settings},
    )
    assert resolver("default") is default_brain
    research_brain = resolver("research")
    assert research_brain.gateway is gateway
    assert research_brain.planner.provider.config.model == "research-model"
    with pytest.raises(ValueError, match="Unknown or unavailable"):
        resolver("client-supplied-model")


def test_model_profile_resolver_rejects_reserved_default_profile() -> None:
    gateway = RegistryToolGateway(registry=ToolRegistry([]), policy=ExecutionPolicy())
    default_brain = create_brain(configured_settings(), gateway)
    with pytest.raises(ValueError, match="Reserved or duplicate"):
        create_brain_resolver(default_brain, {"default": configured_settings()})
