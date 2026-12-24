from datetime import datetime, timedelta, timezone

import pytest

from sofia_runtime.robotics.missions import (
    InvalidMissionTransitionError,
    MissionRecord,
    MissionState,
    transition_mission,
)
from sofia_runtime.robotics.safety import SafetyAssessment, SafetyDecision


def assessment(
    robot_id: str = "robot-1",
    *,
    decision: SafetyDecision = SafetyDecision.CLEAR,
    age_ms: int = 20,
) -> SafetyAssessment:
    now = datetime.now(timezone.utc)
    return SafetyAssessment(
        robot_id=robot_id,
        decision=decision,
        assessed_at=now,
        sensor_observed_at=now - timedelta(milliseconds=age_ms),
        max_sensor_age_ms=250,
    )


def validated_mission() -> MissionRecord:
    return MissionRecord(
        mission_id="mission-1",
        robot_id="robot-1",
        objective="Inspect a simulated room",
        state=MissionState.VALIDATED,
    )


def test_mission_requires_explicit_approval_before_running():
    mission = validated_mission()
    with pytest.raises(InvalidMissionTransitionError, match="transition not allowed"):
        transition_mission(mission, MissionState.RUNNING, safety_assessment=assessment())
    with pytest.raises(InvalidMissionTransitionError, match="approval_id"):
        transition_mission(mission, MissionState.APPROVED)


def test_mission_requires_matching_fresh_clear_safety_assessment():
    approved = transition_mission(
        validated_mission(), MissionState.APPROVED, approval_id="approval-123"
    )
    with pytest.raises(InvalidMissionTransitionError, match="matching robot"):
        transition_mission(
            approved, MissionState.RUNNING, safety_assessment=assessment("other-robot")
        )
    with pytest.raises(InvalidMissionTransitionError, match="blocked or sensor data is stale"):
        transition_mission(
            approved,
            MissionState.RUNNING,
            safety_assessment=assessment(age_ms=1000),
        )
    with pytest.raises(InvalidMissionTransitionError, match="blocked or sensor data is stale"):
        transition_mission(
            approved,
            MissionState.RUNNING,
            safety_assessment=assessment(decision=SafetyDecision.BLOCK),
        )


def test_mission_happy_path_is_explicit_and_immutable():
    created = MissionRecord(
        mission_id="mission-2",
        robot_id="robot-1",
        objective="Inspect a simulated room",
    )
    validated = transition_mission(created, MissionState.VALIDATED)
    approved = transition_mission(
        validated, MissionState.APPROVED, approval_id="approval-456"
    )
    running = transition_mission(
        approved, MissionState.RUNNING, safety_assessment=assessment()
    )
    verifying = transition_mission(running, MissionState.VERIFYING)
    completed = transition_mission(verifying, MissionState.COMPLETED)

    assert created.state == MissionState.CREATED
    assert approved.approval_id == "approval-456"
    assert running.safety_assessment is not None
    assert completed.state == MissionState.COMPLETED


def test_terminal_missions_cannot_be_restarted():
    completed = MissionRecord(
        mission_id="mission-3",
        robot_id="robot-1",
        objective="Completed simulation",
        state=MissionState.COMPLETED,
    )
    with pytest.raises(InvalidMissionTransitionError):
        transition_mission(completed, MissionState.RUNNING)
