import asyncio
from datetime import datetime, timezone

import pytest
from pydantic import ValidationError

from sofia_runtime.robotics.adapters.mock import MockRobotAdapter
from sofia_runtime.robotics.contracts import (
    RobotCapability,
    RobotDescriptor,
    RobotIdentity,
    RobotState,
    RobotStatus,
)
from sofia_runtime.robotics.registry import (
    RobotAlreadyRegisteredError,
    RobotNotFoundError,
    RobotRegistry,
)


def descriptor(robot_id: str = "mock-robot-01") -> RobotDescriptor:
    return RobotDescriptor(
        identity=RobotIdentity(
            robot_id=robot_id,
            manufacturer="Sofia Simulation",
            model="MockBot",
        ),
        display_name="Mock Robot",
        capabilities=(
            RobotCapability(name="navigation"),
            RobotCapability(name="vision"),
        ),
    )


def test_robot_identity_and_capabilities_are_validated():
    assert descriptor().identity.robot_id == "mock-robot-01"
    with pytest.raises(ValidationError):
        RobotIdentity(robot_id="../unsafe")
    with pytest.raises(ValidationError):
        RobotCapability(name="Move Motors")


def test_robot_descriptor_rejects_duplicate_capabilities():
    capability = RobotCapability(name="vision")
    with pytest.raises(ValidationError, match="unique"):
        RobotDescriptor(
            identity=RobotIdentity(robot_id="robot-1"),
            display_name="Robot",
            capabilities=(capability, capability),
        )


def test_robot_state_requires_timezone_aware_timestamp():
    with pytest.raises(ValidationError, match="timezone-aware"):
        RobotState(
            robot_id="robot-1",
            status=RobotStatus.ONLINE,
            observed_at=datetime(2026, 1, 1),
        )


def test_robot_state_bounds_battery_fraction():
    with pytest.raises(ValidationError):
        RobotState(
            robot_id="robot-1",
            status=RobotStatus.ONLINE,
            battery_fraction=1.5,
        )


def test_mock_adapter_lifecycle_and_simulated_faults():
    async def scenario():
        adapter = MockRobotAdapter(descriptor())
        assert (await adapter.get_state()).status == RobotStatus.OFFLINE
        assert (await adapter.connect()).status == RobotStatus.ONLINE
        assert adapter.set_simulated_fault("MOTOR_TEMP").status == RobotStatus.FAULTED
        assert (await adapter.disconnect()).status == RobotStatus.OFFLINE
        assert adapter.set_simulated_emergency_stop().status == RobotStatus.EMERGENCY_STOP
        assert (await adapter.connect()).status == RobotStatus.EMERGENCY_STOP

    asyncio.run(scenario())


def test_registry_registers_lists_and_prevents_duplicate_ids():
    registry = RobotRegistry()
    adapter = MockRobotAdapter(descriptor())
    registry.register(adapter)
    assert len(registry) == 1
    assert [item.identity.robot_id for item in registry.list_descriptors()] == [
        "mock-robot-01"
    ]
    with pytest.raises(RobotAlreadyRegisteredError):
        registry.register(MockRobotAdapter(descriptor()))


def test_registry_lookup_and_state_are_scoped_to_registered_robot():
    async def scenario():
        registry = RobotRegistry()
        adapter = MockRobotAdapter(descriptor())
        registry.register(adapter)
        state = await registry.get_state("mock-robot-01")
        assert state.robot_id == "mock-robot-01"
        assert state.status == RobotStatus.OFFLINE
        with pytest.raises(RobotNotFoundError):
            await registry.get_state("unknown")

    asyncio.run(scenario())


def test_registry_unregister_returns_descriptor():
    registry = RobotRegistry()
    registry.register(MockRobotAdapter(descriptor()))
    removed = registry.unregister("mock-robot-01")
    assert removed.identity.robot_id == "mock-robot-01"
    assert len(registry) == 0
    with pytest.raises(RobotNotFoundError):
        registry.get_descriptor("mock-robot-01")
