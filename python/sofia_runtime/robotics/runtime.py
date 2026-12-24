"""Observation-only robotics control plane joining registry and event bus.

This service manages discovery and telemetry only. It has no mission execution,
actuator, motor, or hardware command surface.
"""

from __future__ import annotations

from sofia_runtime.robotics.adapters.base import RobotAdapter
from sofia_runtime.robotics.contracts import RobotDescriptor, RobotState
from sofia_runtime.robotics.events import RoboticsEvent, RoboticsEventBus, RoboticsEventType
from sofia_runtime.robotics.registry import RobotRegistry


class RoboticsRuntime:
    def __init__(
        self,
        *,
        registry: RobotRegistry | None = None,
        event_bus: RoboticsEventBus | None = None,
        sender_id: str = "sofia.robotics.runtime",
    ) -> None:
        if not sender_id.strip():
            raise ValueError("sender_id must not be empty")
        self.registry = registry or RobotRegistry()
        self.event_bus = event_bus or RoboticsEventBus()
        self.sender_id = sender_id

    async def register(self, adapter: RobotAdapter) -> RobotDescriptor:
        descriptor = self.registry.register(adapter)
        await self.event_bus.publish(
            RoboticsEvent(
                event_type=RoboticsEventType.ROBOT_DISCOVERED,
                sender_id=self.sender_id,
                robot_id=descriptor.identity.robot_id,
                payload={
                    "manufacturer": descriptor.identity.manufacturer,
                    "model": descriptor.identity.model,
                    "display_name": descriptor.display_name,
                    "capabilities": [item.name for item in descriptor.capabilities],
                },
            )
        )
        return descriptor

    async def connect(self, robot_id: str) -> RobotState:
        state = await self.registry.get_adapter(robot_id).connect()
        event_type = (
            RoboticsEventType.ROBOT_CONNECTED
            if state.status.value == "online"
            else RoboticsEventType.ROBOT_STATE_UPDATED
        )
        await self._publish_state(state, event_type)
        return state

    async def disconnect(self, robot_id: str) -> RobotState:
        state = await self.registry.get_adapter(robot_id).disconnect()
        await self._publish_state(state, RoboticsEventType.ROBOT_STATE_UPDATED)
        return state

    async def refresh_state(self, robot_id: str) -> RobotState:
        state = await self.registry.get_state(robot_id)
        await self._publish_state(state, RoboticsEventType.ROBOT_STATE_UPDATED)
        return state

    async def _publish_state(
        self, state: RobotState, event_type: RoboticsEventType
    ) -> None:
        await self.event_bus.publish(
            RoboticsEvent(
                event_type=event_type,
                sender_id=self.sender_id,
                robot_id=state.robot_id,
                occurred_at=state.observed_at,
                payload={
                    "status": state.status.value,
                    "battery_fraction": state.battery_fraction,
                    "fault_code": state.fault_code,
                    "detail": state.detail,
                },
            )
        )
