"""Typed runtime configuration; secrets are read only from environment variables."""
from pydantic import AliasChoices, Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="SOFIA_", extra="ignore")

    environment: str = "development"
    state_dir: str = "/var/lib/sofia"
    tool_root: str = ""
    sandbox_enabled: bool = False
    sandbox_bwrap_path: str = ""
    sandbox_prlimit_path: str = ""
    api_host: str = "0.0.0.0"
    api_port: int = 8000
    log_level: str = "INFO"

    # Browser automation is enabled by host configuration, not per-task setup.
    browser_proxy_url: str = ""
    browser_egress_proxy_verified: bool = False
    browser_headless: bool = True

    # Background execution is opt-in; the host must explicitly compose a safe gateway.
    worker_enabled: bool = False
    worker_lease_seconds: float = 30.0
    worker_poll_interval: float = 1.0

    # Accept both the canonical Python names and the established Railway names.
    # AliasChoices keeps secrets out of source and avoids silently starting unauthenticated.
    api_bearer_token: SecretStr = Field(
        default=SecretStr(""),
        validation_alias=AliasChoices("SOFIA_API_BEARER_TOKEN", "SOFIA_API_KEY"),
    )
    audit_secret: SecretStr = SecretStr("")
    api_principal_id: str = "api-client"

    model_provider: str = "openai-compatible"
    model_base_url: str = Field(
        default="",
        validation_alias=AliasChoices("SOFIA_MODEL_BASE_URL", "SOFIA_BASE_URL"),
    )
    model_api_key: SecretStr = Field(
        default=SecretStr(""),
        validation_alias=AliasChoices("SOFIA_MODEL_API_KEY", "SOFIA_PROVIDER_API_KEY"),
    )
    model_name: str = Field(
        default="",
        validation_alias=AliasChoices("SOFIA_MODEL_NAME", "SOFIA_MODEL"),
    )
    model_timeout_seconds: float = 90.0
    model_max_retries: int = 2

    @property
    def model_is_configured(self) -> bool:
        return bool(self.model_base_url and self.model_api_key.get_secret_value() and self.model_name)
