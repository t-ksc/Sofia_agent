"""Validated domain contracts shared by robot adapters and Sofia services."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator


class RobotStatus(StrEnum):
    OFFLINE = "offline"
    CONNECTING = "connecting"
    ONLINE = "online"
    BUSY = "busy"
    FAULTED = "faulted"
    EMERGENCY_STOP = "emergency_stop"


class RobotIdentity(BaseModel):
    """Stable logical identity; it is not proof of device authenticity."""

    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    robot_id: str = Field(
        min_length=1,
        max_length=100,
        pattern=r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$",
    )
    manufacturer: str = Field(default="unknown", min_length=1, max_length=120)
    model: str = Field(default="unknown", min_length=1, max_length=120)
    hardware_revision: str | None = Field(default=None, max_length=80)


class RobotCapability(BaseModel):
    """A declared capability label, not an authorization to execute it."""

    model_config = ConfigDict(extra="forbid", frozen=True, str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=100, pattern=r"^[a-z][a-z0-9_.-]*$")
    version: str = Field(default="1", min_length=1, max_length=40)
    description: str = Field(default="", max_length=500)


class RobotDescriptor(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    identity: RobotIdentity
    display_name: str = Field(min_length=1, max_length=160)
    capabilities: tuple[RobotCapability, ...] = Field(default_factory=tuple, max_length=128)
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("capabilities")
    @classmethod
    def capabilities_are_unique(
        cls, value: tuple[RobotCapability, ...]
    ) -> tuple[RobotCapability, ...]:
        names = [item.name for item in value]
        if len(names) != len(set(names)):
            raise ValueError("robot capability names must be unique")
        return value


class RobotState(BaseModel):
    """Read-only observation snapshot from an adapter."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    robot_id: str = Field(min_length=1, max_length=100)
    status: RobotStatus
    observed_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    battery_fraction: float | None = Field(default=None, ge=0.0, le=1.0)
    fault_code: str | None = Field(default=None, max_length=120)
    detail: str = Field(default="", max_length=1000)

    @field_validator("observed_at")
    @classmethod
    def timestamp_must_be_timezone_aware(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("observed_at must be timezone-aware")
        return value
