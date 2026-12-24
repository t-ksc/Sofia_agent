import asyncio

from sofia_runtime.robotics.adapters.mock import MockRobotAdapter
from sofia_runtime.robotics.contracts import RobotDescriptor, RobotIdentity, RobotStatus
from sofia_runtime.robotics.events import RoboticsEventType
from sofia_runtime.robotics.runtime import RoboticsRuntime


def make_adapter():
    return MockRobotAdapter(
        RobotDescriptor(
            identity=RobotIdentity(robot_id="robot-runtime-1", manufacturer="Sofia", model="Mock"),
            display_name="Runtime Mock",
        )
    )


def test_runtime_publishes_discovery_and_connection_events():
    async def scenario():
        runtime = RoboticsRuntime()
        subscription = await runtime.event_bus.subscribe()
        await runtime.register(make_adapter())
        discovered = await subscription.get()
        assert discovered.event_type == RoboticsEventType.ROBOT_DISCOVERED
        assert discovered.robot_id == "robot-runtime-1"

        state = await runtime.connect("robot-runtime-1")
        connected = await subscription.get()
        assert state.status == RobotStatus.ONLINE
        assert connected.event_type == RoboticsEventType.ROBOT_CONNECTED
        assert connected.payload["status"] == "online"
        await subscription.close()

    asyncio.run(scenario())


def test_runtime_publishes_fault_and_disconnect_telemetry():
    async def scenario():
        runtime = RoboticsRuntime()
        subscription = await runtime.event_bus.subscribe()
        adapter = make_adapter()
        await runtime.register(adapter)
        await subscription.get()

        adapter.set_simulated_fault("SIM_FAULT", "simulated only")
        fault = await runtime.refresh_state("robot-runtime-1")
        fault_event = await subscription.get()
        assert fault.status == RobotStatus.FAULTED
        assert fault_event.event_type == RoboticsEventType.ROBOT_STATE_UPDATED
        assert fault_event.payload["fault_code"] == "SIM_FAULT"

        offline = await runtime.disconnect("robot-runtime-1")
        offline_event = await subscription.get()
        assert offline.status == RobotStatus.OFFLINE
        assert offline_event.payload["status"] == "offline"
        await subscription.close()

    asyncio.run(scenario())
