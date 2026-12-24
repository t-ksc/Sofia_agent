import asyncio

from sofia_runtime.security import ExecutionPolicy, ToolEffect
from sofia_runtime.tools import RegistryToolGateway, SofiaTool, ToolContext, ToolRegistry


def test_browser_navigate_compatibility_alias() -> None:
    async def run(_input, _context):
        return "ok"
    tool = SofiaTool("browser.goto", "Navigate", {"type": "object", "properties": {}, "additionalProperties": False}, run)
    registry = ToolRegistry([tool])
    assert registry.get("browser.navigate") is tool
    assert any(item.name == "browser.navigate" for item in registry.list())


def test_gateway_blocks_unknown_tool() -> None:
    gateway = RegistryToolGateway(registry=ToolRegistry([]), policy=ExecutionPolicy())
    result = asyncio.run(gateway.execute("missing.tool", {}, ToolContext(runtime=None)))
    assert result.ok is False
    assert result.error and result.error["category"] == "tool_error"


def test_gateway_enforces_network_policy() -> None:
    async def run(_input, _context):
        return {"url": "https://example.com"}
    tool = SofiaTool("browser.goto", "Navigate", {"type": "object", "properties": {}, "additionalProperties": False}, run)
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(gateway.execute("browser.goto", {}, ToolContext(runtime=None)))
    assert result.ok is False
    assert result.error and result.error["category"] == "permission_error"


def test_gateway_requires_approval_for_file_writes() -> None:
    class Approve:
        async def request(self, **_kwargs):
            return True
    async def run(_input, _context):
        return "written"
    tool = SofiaTool("workspace.write_file", "Write", {"type": "object", "properties": {}, "required": [], "additionalProperties": False}, run, (ToolEffect.WRITE,))
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy(), approval=Approve())
    result = asyncio.run(gateway.execute("workspace.write_file", {}, ToolContext(runtime=None)))
    assert result.ok is True


def test_gateway_times_out_pending_approval_without_running_tool() -> None:
    class SlowApproval:
        async def request(self, **_kwargs):
            await asyncio.sleep(1)
            return True

    async def run(_input, _context):
        run.called = True
        return "should not run"
    run.called = False
    tool = SofiaTool("workspace.write_file", "Write", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, run)
    gateway = RegistryToolGateway(
        registry=ToolRegistry([tool]), policy=ExecutionPolicy(),
        approval=SlowApproval(), approval_timeout_seconds=0.01,
    )
    result = asyncio.run(gateway.execute("workspace.write_file", {}, ToolContext(runtime=None)))
    assert not result.ok
    assert result.error and result.error["category"] == "approval_timeout"
    assert not run.called


def test_gateway_cancels_pending_approval_without_running_tool() -> None:
    class SlowApproval:
        async def request(self, **_kwargs):
            await asyncio.sleep(1)
            return True

    async def run(_input, _context):
        run.called = True
        return "should not run"
    run.called = False
    tool = SofiaTool("workspace.write_file", "Write", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, run)
    gateway = RegistryToolGateway(
        registry=ToolRegistry([tool]), policy=ExecutionPolicy(), approval=SlowApproval(),
    )

    async def scenario():
        cancelled = asyncio.Event()
        task = asyncio.create_task(gateway.execute(
            "workspace.write_file", {}, ToolContext(runtime=None, cancelled=cancelled),
        ))
        await asyncio.sleep(0)
        cancelled.set()
        try:
            await task
        except asyncio.CancelledError:
            return
        raise AssertionError("Expected cancellation to propagate")

    asyncio.run(scenario())
    assert not run.called


def test_gateway_cancels_running_tool_when_run_is_cancelled() -> None:
    async def run(_input, _context):
        run.started.set()
        try:
            await asyncio.sleep(10)
        finally:
            run.stopped.set()
    run.started = asyncio.Event()
    run.stopped = asyncio.Event()
    tool = SofiaTool("workspace.read_file", "Read", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, run)
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())

    async def scenario():
        cancelled = asyncio.Event()
        task = asyncio.create_task(gateway.execute(
            "workspace.read_file", {}, ToolContext(runtime=None, cancelled=cancelled),
        ))
        await run.started.wait()
        cancelled.set()
        try:
            await task
        except asyncio.CancelledError:
            pass
        else:
            raise AssertionError("Expected cancellation to propagate")
        assert run.stopped.is_set()

    asyncio.run(scenario())

from sofia_runtime.capabilities import CapabilityGrant, CapabilityPolicy, Decision, Effect


def test_gateway_uses_explicit_capability_grant_instead_of_global_switches() -> None:
    async def run(_input, _context):
        return "read"
    tool = SofiaTool("workspace.read_file", "Read", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, run)
    policy = CapabilityPolicy((CapabilityGrant(
        "owner", "workspace.read_file", frozenset({"project"}),
        frozenset({Effect.READ}),
    ),))
    gateway = RegistryToolGateway(
        registry=ToolRegistry([tool]), policy=ExecutionPolicy(allow_tools=False),
        capability_policy=policy,
    )
    result = asyncio.run(gateway.execute(
        "workspace.read_file", {},
        ToolContext(runtime=None, principal_id="owner", capability_scope="project"),
    ))
    assert result.ok is True
    assert result.data == "read"


def test_gateway_capability_mode_denies_missing_grant() -> None:
    async def run(_input, _context):
        return "should not run"
    tool = SofiaTool("workspace.read_file", "Read", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, run)
    gateway = RegistryToolGateway(
        registry=ToolRegistry([tool]), policy=ExecutionPolicy(),
        capability_policy=CapabilityPolicy(),
    )
    result = asyncio.run(gateway.execute(
        "workspace.read_file", {}, ToolContext(runtime=None, principal_id="owner"),
    ))
    assert result.ok is False
    assert result.error and result.error["category"] == "permission_error"


def test_gateway_capability_mode_requires_approval_for_external_effect() -> None:
    class Approve:
        async def request(self, **_kwargs):
            return True
    async def run(_input, _context):
        return "submitted"
    tool = SofiaTool("browser.submit", "Submit", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, run)
    grants = CapabilityPolicy((CapabilityGrant(
        "owner", "browser.submit", frozenset({"account"}),
        frozenset({Effect.READ, Effect.EXTERNAL}),
    ),))
    gateway = RegistryToolGateway(
        registry=ToolRegistry([tool]), policy=ExecutionPolicy(),
        capability_policy=grants, approval=Approve(),
    )
    result = asyncio.run(gateway.execute(
        "browser.submit", {},
        ToolContext(runtime=None, principal_id="owner", capability_scope="account"),
    ))
    assert result.ok is True


def test_gateway_capability_mode_requires_principal() -> None:
    async def run(_input, _context):
        return "should not run"
    tool = SofiaTool("workspace.read_file", "Read", {
        "type": "object", "properties": {}, "additionalProperties": False,
    }, run)
    grants = CapabilityPolicy((CapabilityGrant(
        "owner", "workspace.read_file", frozenset({"default"}),
        frozenset({Effect.READ}),
    ),))
    gateway = RegistryToolGateway(
        registry=ToolRegistry([tool]), policy=ExecutionPolicy(),
        capability_policy=grants,
    )
    result = asyncio.run(gateway.execute(
        "workspace.read_file", {}, ToolContext(runtime=None),
    ))
    assert result.ok is False
    assert result.error and result.error["category"] == "permission_error"


def test_gateway_refreshes_dynamic_capability_policy_for_each_tool_call() -> None:
    async def run(_input, _context):
        return "allowed"

    async def scenario():
        tool = SofiaTool("workspace.read_file", "Read", {
            "type": "object", "properties": {}, "additionalProperties": False,
        }, run)
        allowed = CapabilityPolicy((CapabilityGrant(
            "agent-1", "workspace.read_file", frozenset({"repo-a"}),
            frozenset({Effect.READ}),
        ),))
        current = {"policy": allowed, "loads": 0}

        async def load_policy():
            current["loads"] += 1
            return current["policy"]

        gateway = RegistryToolGateway(
            registry=ToolRegistry([tool]), policy=ExecutionPolicy(),
            capability_policy_provider=load_policy,
        )
        context = ToolContext(
            runtime=None, principal_id="agent-1", capability_scope="repo-a",
        )
        first = await gateway.execute("workspace.read_file", {}, context)
        assert first.ok
        current["policy"] = CapabilityPolicy()
        second = await gateway.execute("workspace.read_file", {}, context)
        assert not second.ok
        assert second.error and second.error["category"] == "permission_error"
        assert current["loads"] == 2

    asyncio.run(scenario())
