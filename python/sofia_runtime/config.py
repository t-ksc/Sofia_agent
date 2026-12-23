"""Typed runtime configuration; secrets are read only from environment variables."""

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_prefix="SOFIA_", extra="ignore")

    environment: str = "development"
    state_dir: str = "/var/lib/sofia"
    api_host: str = "0.0.0.0"
    api_port: int = 8000
    log_level: str = "INFO"


settings = Settings()
