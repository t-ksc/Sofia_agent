"""Mission lifecycle contracts; this module does not dispatch robot actions."""

from __future__ import annotations

from datetime import datetime, timezone
from enum import StrEnum

from pydantic import BaseModel, ConfigDict, Field, field_validator

from sofia_runtime.robotics.safety import SafetyAssessment


class MissionState(StrEnum):
    CREATED = "created"
    VALIDATED = "validated"
    APPROVED = "approved"
    RUNNING = "running"
    VERIFYING = "verifying"
    COMPLETED = "completed"
    REJECTED = "rejected"
    PAUSED = "paused"
    CANCELLED = "cancelled"
    FAILED = "failed"
    RECOVERY_REQUIRED = "recovery_required"


class MissionRecord(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    mission_id: str = Field(min_length=1, max_length=100)
    robot_id: str = Field(min_length=1, max_length=100)
    objective: str = Field(min_length=1, max_length=2000)
    state: MissionState = MissionState.CREATED
    created_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    updated_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    approval_id: str | None = Field(default=None, max_length=100)
    safety_assessment: SafetyAssessment | None = None
    failure_reason: str | None = Field(default=None, max_length=1000)

    @field_validator("created_at", "updated_at")
    @classmethod
    def timestamps_must_be_aware(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("mission timestamps must be timezone-aware")
        return value


_ALLOWED_TRANSITIONS: dict[MissionState, frozenset[MissionState]] = {
    MissionState.CREATED: frozenset({MissionState.VALIDATED, MissionState.REJECTED, MissionState.CANCELLED}),
    MissionState.VALIDATED: frozenset({MissionState.APPROVED, MissionState.REJECTED, MissionState.CANCELLED}),
    MissionState.APPROVED: frozenset({MissionState.RUNNING, MissionState.CANCELLED}),
    MissionState.RUNNING: frozenset({
        MissionState.VERIFYING, MissionState.PAUSED, MissionState.CANCELLED,
        MissionState.FAILED, MissionState.RECOVERY_REQUIRED,
    }),
    MissionState.VERIFYING: frozenset({
        MissionState.COMPLETED, MissionState.FAILED, MissionState.RECOVERY_REQUIRED,
    }),
    MissionState.PAUSED: frozenset({MissionState.RUNNING, MissionState.CANCELLED, MissionState.FAILED}),
    MissionState.RECOVERY_REQUIRED: frozenset({
        MissionState.VALIDATED, MissionState.CANCELLED, MissionState.FAILED,
    }),
    MissionState.REJECTED: frozenset(),
    MissionState.COMPLETED: frozenset(),
    MissionState.CANCELLED: frozenset(),
    MissionState.FAILED: frozenset(),
}


class InvalidMissionTransitionError(ValueError):
    """Raised when a mission attempts an illegal lifecycle transition."""


def transition_mission(
    mission: MissionRecord,
    target: MissionState,
    *,
    approval_id: str | None = None,
    safety_assessment: SafetyAssessment | None = None,
    now: datetime | None = None,
) -> MissionRecord:
    """Create a new immutable mission snapshot after checking transition guards."""
    if target not in _ALLOWED_TRANSITIONS[mission.state]:
        raise InvalidMissionTransitionError(
            f"transition not allowed: {mission.state.value} -> {target.value}"
        )

    updated = now or datetime.now(timezone.utc)
    if updated.tzinfo is None or updated.utcoffset() is None:
        raise ValueError("now must be timezone-aware")

    changes: dict[str, object] = {"state": target, "updated_at": updated}
    if target == MissionState.APPROVED:
        if not approval_id or not approval_id.strip():
            raise InvalidMissionTransitionError("approval_id is required before approval")
        changes["approval_id"] = approval_id
    if target == MissionState.RUNNING:
        assessment = safety_assessment or mission.safety_assessment
        if assessment is None or assessment.robot_id != mission.robot_id:
            raise InvalidMissionTransitionError("matching robot safety assessment is required")
        if not assessment.permits_mission_start(now=updated):
            raise InvalidMissionTransitionError("safety assessment is blocked or sensor data is stale")
        changes["safety_assessment"] = assessment
    return mission.model_copy(update=changes)
