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
    assert result.outcome == "not_started"
    assert result.error and result.error["category"] == "tool_error"


def test_gateway_enforces_network_policy() -> None:
    async def run(_input, _context):
        return {"url": "https://example.com"}
    tool = SofiaTool("browser.goto", "Navigate", {"type": "object", "properties": {}, "additionalProperties": False}, run)
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(gateway.execute("browser.goto", {}, ToolContext(runtime=None)))
    assert result.ok is False
    assert result.outcome == "not_started"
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
    assert result.outcome == "not_started"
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


def test_gateway_marks_read_only_failure_safe_to_retry() -> None:
    async def fail(_input, _context):
        raise RuntimeError("read transport failed")

    tool = SofiaTool("workspace.read_file", "Read", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, fail)
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(gateway.execute("workspace.read_file", {"path": "README.md"}, ToolContext(runtime=None)))
    assert not result.ok
    assert result.outcome == "safe_to_retry"


def test_gateway_marks_failed_write_uncertain() -> None:
    class Approve:
        async def request(self, **_kwargs):
            return True

    async def fail(_input, _context):
        raise RuntimeError("connection lost after write")

    tool = SofiaTool("workspace.write_file", "Write", {
        "type": "object", "properties": {"path": {"type": "string"}},
        "required": ["path"], "additionalProperties": False,
    }, fail, (ToolEffect.WRITE,))
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy(), approval=Approve())
    result = asyncio.run(gateway.execute("workspace.write_file", {"path": "output.txt"}, ToolContext(runtime=None)))
    assert not result.ok
    assert result.outcome == "uncertain"
