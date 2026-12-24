"""Model composition helpers; providers are injected, never globally initialized."""
from __future__ import annotations

from typing import Any, Awaitable, Callable, Mapping

from .brain import BrainLimits, PlanVerifier, SofiaBrain
from .config import Settings
from .provider import ModelConfig, OpenAICompatiblePlanner, OpenAICompatibleProvider, OpenAICompatibleVerifier
from .tools import RegistryToolGateway


def create_planner(settings: Settings, *, on_usage: Callable[[dict[str, Any]], Awaitable[None]] | None = None) -> OpenAICompatiblePlanner:
    if not settings.model_is_configured:
        raise RuntimeError(
            "Model provider is not configured. Set SOFIA_MODEL_BASE_URL, "
            "SOFIA_MODEL_API_KEY, and SOFIA_MODEL_NAME."
        )
    if settings.model_provider != "openai-compatible":
        raise ValueError(f"Unsupported model provider: {settings.model_provider}")
    provider = OpenAICompatibleProvider(ModelConfig(
        name=settings.model_provider,
        base_url=settings.model_base_url,
        api_key=settings.model_api_key.get_secret_value(),
        model=settings.model_name,
        timeout_seconds=settings.model_timeout_seconds,
        max_retries=settings.model_max_retries,
    ), on_usage=on_usage)
    return OpenAICompatiblePlanner(provider)


def create_brain(
    settings: Settings,
    gateway: RegistryToolGateway,
    *,
    limits: BrainLimits = BrainLimits(),
    verifier: PlanVerifier | None = None,
    on_event: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    on_usage: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> SofiaBrain:
    """Compose the configured model planner with the mandatory policy gateway.

    This deliberately does not create tools or grant permissions: callers must
    supply the same explicitly configured gateway used by the runtime.
    """
    planner = create_planner(settings, on_usage=on_usage)
    active_verifier = verifier or OpenAICompatibleVerifier(planner.provider)
    return SofiaBrain(
        planner=planner,
        gateway=gateway,
        limits=limits,
        verifier=active_verifier,
        on_event=on_event,
    )


def create_brain_resolver(
    default_brain: SofiaBrain,
    profiles: Mapping[str, Settings],
    *,
    limits: BrainLimits | None = None,
    on_event: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    on_usage: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
) -> Callable[[str], SofiaBrain]:
    """Create an immutable server-side allowlist of per-agent Brain instances."""
    if not callable(getattr(default_brain, "run", None)):
        raise TypeError("default_brain must provide an async run method")
    gateway = default_brain.gateway
    if gateway is None:
        raise ValueError("default_brain must have an authorized RegistryToolGateway")
    brains: dict[str, SofiaBrain] = {"default": default_brain}
    for profile_id, profile_settings in profiles.items():
        if not isinstance(profile_id, str) or not profile_id.strip():
            raise ValueError("Model profile identifiers must be non-empty strings")
        if profile_id == "default" or profile_id in brains:
            raise ValueError(f"Reserved or duplicate model profile: {profile_id}")
        if not isinstance(profile_settings, Settings):
            raise TypeError(f"Settings are required for model profile: {profile_id}")
        brains[profile_id] = create_brain(
            profile_settings, gateway, limits=limits or default_brain.limits,
            on_event=on_event, on_usage=on_usage,
        )

    def resolve(profile_id: str) -> SofiaBrain:
        if not isinstance(profile_id, str) or profile_id not in brains:
            raise ValueError(f"Unknown or unavailable model profile: {profile_id}")
        return brains[profile_id]

    return resolve
