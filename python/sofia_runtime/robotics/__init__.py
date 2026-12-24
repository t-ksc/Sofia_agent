"""Robotics foundation for Sofia Agent.

This package starts with identity, capability, state, and adapter contracts.
It intentionally exposes no direct actuator or motor-control API.
"""

from sofia_runtime.robotics.contracts import (
    RobotCapability,
    RobotDescriptor,
    RobotIdentity,
    RobotState,
    RobotStatus,
)

__all__ = [
    "RobotCapability",
    "RobotDescriptor",
    "RobotIdentity",
    "RobotState",
    "RobotStatus",
]
