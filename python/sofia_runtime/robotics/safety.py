"""Safety assessment contracts for future robot mission execution.

These contracts are advisory data validation only. They are not a hardware
safety controller, certified interlock, or replacement for a physical E-stop.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field, field_validator


class SafetyDecision(StrEnum):
    CLEAR = "clear"
    BLOCK = "block"
    EMERGENCY_STOP = "emergency_stop"


class SafetyAssessment(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    robot_id: str = Field(min_length=1, max_length=100)
    decision: SafetyDecision
    assessed_at: datetime
    sensor_observed_at: datetime
    max_sensor_age_ms: int = Field(default=250, ge=1, le=60_000)
    reasons: tuple[str, ...] = Field(default_factory=tuple, max_length=32)

    @field_validator("assessed_at", "sensor_observed_at")
    @classmethod
    def timestamps_must_be_aware(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("safety timestamps must be timezone-aware")
        return value

    def permits_mission_start(self, *, now: datetime | None = None) -> bool:
        """Return true only for a clear decision backed by fresh sensor data."""
        if self.decision != SafetyDecision.CLEAR:
            return False
        current = now or datetime.now(timezone.utc)
        if current.tzinfo is None or current.utcoffset() is None:
            raise ValueError("now must be timezone-aware")
        age = current - self.sensor_observed_at
        return timedelta(0) <= age <= timedelta(milliseconds=self.max_sensor_age_ms)
