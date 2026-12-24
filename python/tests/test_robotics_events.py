import asyncio
from datetime import datetime

import pytest
from pydantic import ValidationError

from sofia_runtime.robotics.events import (
    EventBackpressureError,
    RoboticsEvent,
    RoboticsEventBus,
    RoboticsEventType,
)


def event(event_type=RoboticsEventType.ROBOT_STATE_UPDATED, **kwargs):
    return RoboticsEvent(
        event_type=event_type,
        sender_id="robot-adapter:test",
        robot_id="robot-1",
        payload={"status": "online"},
        **kwargs,
    )


def test_event_rejects_naive_timestamps_and_non_json_payloads():
    with pytest.raises(ValidationError, match="timezone-aware"):
        event(occurred_at=datetime(2026, 1, 1))
    with pytest.raises(ValidationError, match="JSON-compatible"):
        event(payload={"not_json": object()})


def test_event_bus_fans_out_and_assigns_monotonic_sequence():
    async def scenario():
        bus = RoboticsEventBus()
        first = await bus.subscribe()
        second = await bus.subscribe({RoboticsEventType.ROBOT_STATE_UPDATED})

        one = await bus.publish(event())
        two = await bus.publish(event())
        assert one.sequence == 1
        assert two.sequence == 2
        assert (await first.get()).event_id == one.event_id
        assert (await second.get()).sequence == 1
        assert (await first.get()).sequence == 2
        await first.close()
        await second.close()
        assert bus.subscriber_count == 0

    asyncio.run(scenario())


def test_event_bus_filters_subscriptions():
    async def scenario():
        bus = RoboticsEventBus()
        subscription = await bus.subscribe({RoboticsEventType.SAFETY_WARNING})
        await bus.publish(event())
        assert subscription.pending == 0
        await bus.publish(event(RoboticsEventType.SAFETY_WARNING))
        assert (await subscription.get()).event_type == RoboticsEventType.SAFETY_WARNING
        await subscription.close()

    asyncio.run(scenario())


def test_event_bus_refuses_to_silently_drop_when_queue_is_full():
    async def scenario():
        bus = RoboticsEventBus(max_queue_size=1)
        subscription = await bus.subscribe()
        await bus.publish(event())
        with pytest.raises(EventBackpressureError, match="queue"):
            await bus.publish(event())
        assert subscription.pending == 1
        await subscription.close()

    asyncio.run(scenario())


def test_event_bus_sequence_advances_only_for_successful_publication():
    async def scenario():
        bus = RoboticsEventBus(max_queue_size=1)
        subscription = await bus.subscribe()
        first = await bus.publish(event())
        with pytest.raises(EventBackpressureError):
            await bus.publish(event())
        await subscription.get()
        second = await bus.publish(event())
        assert (first.sequence, second.sequence) == (1, 2)
        await subscription.close()

    asyncio.run(scenario())
