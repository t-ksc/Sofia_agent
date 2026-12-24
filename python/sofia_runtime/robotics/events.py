"""Validated robotics event envelope and bounded in-process event bus.

This is a process-local transport for the first robotics slice. It is not a
durable broker, authenticated network protocol, or distributed ordering system.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from datetime import datetime, timezone
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, field_validator


class RoboticsEventType(StrEnum):
    ROBOT_DISCOVERED = "robot.discovered"
    ROBOT_CONNECTED = "robot.connected"
    ROBOT_STATE_UPDATED = "robot.state.updated"
    PERCEPTION_OBJECT_DETECTED = "perception.object.detected"
    WORLD_OBSTACLE_DETECTED = "world.obstacle.detected"
    TASK_CREATED = "task.created"
    TASK_APPROVED = "task.approved"
    ACTION_REQUESTED = "action.requested"
    ACTION_COMPLETED = "action.completed"
    SAFETY_WARNING = "safety.warning"
    SAFETY_EMERGENCY_STOP = "safety.emergency_stop"
    LEARNING_SKILL_EVALUATED = "learning.skill.evaluated"


class RoboticsEvent(BaseModel):
    """Event metadata with explicit producer identity and trace correlation."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    event_id: str = Field(default_factory=lambda: str(uuid.uuid4()), min_length=1, max_length=100)
    event_type: RoboticsEventType
    sender_id: str = Field(min_length=1, max_length=120)
    robot_id: str | None = Field(default=None, max_length=100)
    trace_id: str = Field(default_factory=lambda: str(uuid.uuid4()), min_length=1, max_length=100)
    sequence: int = Field(default=0, ge=0)
    occurred_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))
    payload: dict[str, Any] = Field(default_factory=dict)

    @field_validator("occurred_at")
    @classmethod
    def timestamp_must_be_aware(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("occurred_at must be timezone-aware")
        return value

    @field_validator("payload")
    @classmethod
    def payload_must_be_json_compatible(cls, value: dict[str, Any]) -> dict[str, Any]:
        try:
            json.dumps(value, ensure_ascii=False, allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise ValueError("event payload must contain finite JSON-compatible values") from exc
        return value


class EventBackpressureError(RuntimeError):
    """Raised rather than silently dropping an event when a subscriber is full."""


class EventSubscription:
    def __init__(self, bus: "RoboticsEventBus", subscription_id: str,
                 queue: asyncio.Queue[RoboticsEvent]) -> None:
        self._bus = bus
        self.subscription_id = subscription_id
        self._queue = queue
        self._closed = False

    async def get(self, *, timeout: float | None = None) -> RoboticsEvent:
        if self._closed:
            raise RuntimeError("event subscription is closed")
        if timeout is None:
            return await self._queue.get()
        if timeout <= 0:
            raise ValueError("timeout must be positive")
        return await asyncio.wait_for(self._queue.get(), timeout=timeout)

    def get_nowait(self) -> RoboticsEvent:
        if self._closed:
            raise RuntimeError("event subscription is closed")
        return self._queue.get_nowait()

    @property
    def pending(self) -> int:
        return self._queue.qsize()

    async def close(self) -> None:
        if not self._closed:
            self._closed = True
            await self._bus.unsubscribe(self.subscription_id)


class RoboticsEventBus:
    """Bounded local fan-out with monotonic process-local sequence numbers."""

    def __init__(self, *, max_queue_size: int = 256) -> None:
        if max_queue_size < 1:
            raise ValueError("max_queue_size must be at least 1")
        self._max_queue_size = max_queue_size
        self._sequence = 0
        self._subscribers: dict[str, tuple[frozenset[RoboticsEventType] | None,
                                           asyncio.Queue[RoboticsEvent]]] = {}
        self._lock = asyncio.Lock()

    async def subscribe(
        self, event_types: set[RoboticsEventType] | None = None
    ) -> EventSubscription:
        queue: asyncio.Queue[RoboticsEvent] = asyncio.Queue(maxsize=self._max_queue_size)
        subscription_id = str(uuid.uuid4())
        async with self._lock:
            self._subscribers[subscription_id] = (
                frozenset(event_types) if event_types is not None else None,
                queue,
            )
        return EventSubscription(self, subscription_id, queue)

    async def unsubscribe(self, subscription_id: str) -> bool:
        async with self._lock:
            return self._subscribers.pop(subscription_id, None) is not None

    async def publish(self, event: RoboticsEvent) -> RoboticsEvent:
        async with self._lock:
            recipients = [
                queue
                for filters, queue in self._subscribers.values()
                if filters is None or event.event_type in filters
            ]
            full = [queue for queue in recipients if queue.full()]
            if full:
                raise EventBackpressureError(
                    f"event not published: {len(full)} subscriber queue(s) are full"
                )
            self._sequence += 1
            sequenced = event.model_copy(update={"sequence": self._sequence})
            for queue in recipients:
                queue.put_nowait(sequenced)
            return sequenced

    @property
    def subscriber_count(self) -> int:
        return len(self._subscribers)
