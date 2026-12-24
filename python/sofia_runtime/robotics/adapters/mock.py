"""Deterministic in-memory robot adapter for tests and simulation scaffolding."""

from __future__ import annotations

from datetime import datetime, timezone

from sofia_runtime.robotics.adapters.base import RobotAdapter
from sofia_runtime.robotics.contracts import RobotDescriptor, RobotState, RobotStatus


class MockRobotAdapter(RobotAdapter):
    """A non-physical robot implementation with no actuator-control methods."""

    def __init__(
        self,
        descriptor: RobotDescriptor,
        *,
        battery_fraction: float | None = 1.0,
    ) -> None:
        self._descriptor = descriptor
        self._status = RobotStatus.OFFLINE
        self._battery_fraction = battery_fraction
        self._fault_code: str | None = None
        self._detail = "Mock robot is offline."

    @property
    def descriptor(self) -> RobotDescriptor:
        return self._descriptor

    def _snapshot(self) -> RobotState:
        return RobotState(
            robot_id=self._descriptor.identity.robot_id,
            status=self._status,
            observed_at=datetime.now(timezone.utc),
            battery_fraction=self._battery_fraction,
            fault_code=self._fault_code,
            detail=self._detail,
        )

    async def connect(self) -> RobotState:
        if self._status == RobotStatus.EMERGENCY_STOP:
            return self._snapshot()
        self._status = RobotStatus.ONLINE
        self._detail = "Mock robot connected."
        return self._snapshot()

    async def disconnect(self) -> RobotState:
        self._status = RobotStatus.OFFLINE
        self._detail = "Mock robot disconnected."
        return self._snapshot()

    async def get_state(self) -> RobotState:
        return self._snapshot()

    def set_simulated_fault(self, fault_code: str, detail: str = "") -> RobotState:
        """Inject a simulation fault; this does not interact with hardware."""
        self._fault_code = fault_code
        self._status = RobotStatus.FAULTED
        self._detail = detail or "Simulated robot fault."
        return self._snapshot()

    def set_simulated_emergency_stop(self, detail: str = "") -> RobotState:
        """Latch the simulated emergency-stop state."""
        self._status = RobotStatus.EMERGENCY_STOP
        self._detail = detail or "Simulated emergency stop is active."
        return self._snapshot()
