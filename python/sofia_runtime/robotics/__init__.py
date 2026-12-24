"""Robotics foundation for Sofia Agent.

The initial package exposes validated domain, event, mission, and safety
contracts. It intentionally provides no direct actuator or motor-control API.
"""

from sofia_runtime.robotics.contracts import (
    RobotCapability,
    RobotDescriptor,
    RobotIdentity,
    RobotState,
    RobotStatus,
)
from sofia_runtime.robotics.events import RoboticsEvent, RoboticsEventBus, RoboticsEventType
from sofia_runtime.robotics.missions import MissionRecord, MissionState
from sofia_runtime.robotics.safety import SafetyAssessment, SafetyDecision
from sofia_runtime.robotics.runtime import RoboticsRuntime

__all__ = [
    "MissionRecord",
    "MissionState",
    "RobotCapability",
    "RobotDescriptor",
    "RobotIdentity",
    "RobotState",
    "RobotStatus",
    "RoboticsEvent",
    "RoboticsEventBus",
    "RoboticsEventType",
    "RoboticsRuntime",
    "SafetyAssessment",
    "SafetyDecision",
]
