"""Hardware-neutral adapter interface.

The initial interface is observation-only. Actuator methods must be introduced
later behind an independently enforced safety controller.
"""

from __future__ import annotations

from abc import ABC, abstractmethod

from sofia_runtime.robotics.contracts import RobotDescriptor, RobotState


class RobotAdapter(ABC):
    @property
    @abstractmethod
    def descriptor(self) -> RobotDescriptor:
        """Return the adapter's immutable robot descriptor."""

    @abstractmethod
    async def connect(self) -> RobotState:
        """Connect to the device or simulation and return its current state."""

    @abstractmethod
    async def disconnect(self) -> RobotState:
        """Disconnect safely and return the resulting state."""

    @abstractmethod
    async def get_state(self) -> RobotState:
        """Return a fresh observation snapshot."""
