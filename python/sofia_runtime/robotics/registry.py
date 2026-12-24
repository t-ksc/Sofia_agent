"""In-memory registry for validated robot descriptors and adapters."""

from __future__ import annotations

from sofia_runtime.robotics.adapters.base import RobotAdapter
from sofia_runtime.robotics.contracts import RobotDescriptor, RobotState


class RobotAlreadyRegisteredError(ValueError):
    """Raised when a robot ID is registered more than once."""


class RobotNotFoundError(KeyError):
    """Raised when a requested robot ID is not registered."""


class RobotRegistry:
    """Process-local registry; persistence and authenticated discovery are future work."""

    def __init__(self) -> None:
        self._adapters: dict[str, RobotAdapter] = {}

    def register(self, adapter: RobotAdapter) -> RobotDescriptor:
        robot_id = adapter.descriptor.identity.robot_id
        if robot_id in self._adapters:
            raise RobotAlreadyRegisteredError(f"robot already registered: {robot_id}")
        self._adapters[robot_id] = adapter
        return adapter.descriptor

    def get_descriptor(self, robot_id: str) -> RobotDescriptor:
        adapter = self._adapters.get(robot_id)
        if adapter is None:
            raise RobotNotFoundError(robot_id)
        return adapter.descriptor

    def get_adapter(self, robot_id: str) -> RobotAdapter:
        adapter = self._adapters.get(robot_id)
        if adapter is None:
            raise RobotNotFoundError(robot_id)
        return adapter

    async def get_state(self, robot_id: str) -> RobotState:
        return await self.get_adapter(robot_id).get_state()

    def list_descriptors(self) -> list[RobotDescriptor]:
        return [
            self._adapters[robot_id].descriptor
            for robot_id in sorted(self._adapters)
        ]

    def unregister(self, robot_id: str) -> RobotDescriptor:
        adapter = self._adapters.pop(robot_id, None)
        if adapter is None:
            raise RobotNotFoundError(robot_id)
        return adapter.descriptor

    def __len__(self) -> int:
        return len(self._adapters)
