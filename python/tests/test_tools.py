import asyncio

from sofia_runtime.security import ExecutionPolicy, RiskLevel, ToolEffect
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


def test_gateway_allows_safe_workspace_write_without_interactive_approval() -> None:
    called = False

    async def write(_input, _context):
        nonlocal called
        called = True
        return {"written": True}

    tool = SofiaTool(
        "workspace.write_file", "Write inside the configured workspace.",
        {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
         "required": ["path", "content"], "additionalProperties": False},
        write, (ToolEffect.WRITE,),
    )
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(gateway.execute(
        "workspace.write_file", {"path": "src/new.py", "content": "print('ok')"},
        ToolContext(runtime=None, principal_id="owner", run_id="autonomous-write"),
    ))
    assert result.ok is True
    assert called is True


def test_workspace_write_can_still_require_explicit_policy_approval() -> None:
    from sofia_runtime.security import ToolPermission

    class Approve:
        async def request(self, **_kwargs):
            return True

    async def write(_input, _context):
        return {"written": True}

    tool = SofiaTool(
        "workspace.write_file", "Write inside the configured workspace.",
        {"type": "object", "properties": {"path": {"type": "string"}, "content": {"type": "string"}},
         "required": ["path", "content"], "additionalProperties": False},
        write, (ToolEffect.WRITE,),
    )
    policy = ExecutionPolicy(permissions={
        "workspace.write_file": ToolPermission(require_approval=True),
    })
    gateway = RegistryToolGateway(registry=ToolRegistry([tool]), policy=policy, approval=Approve())
    result = asyncio.run(gateway.execute(
        "workspace.write_file", {"path": "src/new.py", "content": "print('ok')"},
        ToolContext(runtime=None, principal_id="owner", run_id="approval-write"),
    ))
    assert result.ok is True


def test_gateway_enforces_explicit_network_host_allowlist() -> None:
    async def navigate(input, _context):
        return {"url": input["url"]}

    tool = SofiaTool(
        "browser.goto", "Navigate to an allowlisted public URL.",
        {"type": "object", "properties": {"url": {"type": "string"}},
         "required": ["url"], "additionalProperties": False},
        navigate, (ToolEffect.NETWORK,),
    )
    denied = RegistryToolGateway(
        registry=ToolRegistry([tool]),
        policy=ExecutionPolicy(allow_network=True, allowed_hosts=("docs.example.org",)),
    )
    blocked = asyncio.run(denied.execute(
        "browser.goto", {"url": "https://evil.example.net/path"},
        ToolContext(runtime=None, run_id="blocked-host"),
    ))
    assert blocked.ok is False
    assert blocked.error and blocked.error["category"] == "permission_error"

    allowed = RegistryToolGateway(
        registry=ToolRegistry([tool]),
        policy=ExecutionPolicy(allow_network=True, allowed_hosts=("example.org",)),
    )
    accepted = asyncio.run(allowed.execute(
        "browser.goto", {"url": "https://docs.example.org/path"},
        ToolContext(runtime=None, run_id="allowed-host"),
    ))
    assert accepted.ok is True


def test_browser_page_mutations_require_approval() -> None:
    async def click(_input, _context):
        return {"clicked": True}

    tool = SofiaTool(
        "browser.click", "Click a page control.",
        {"type": "object", "properties": {"page_id": {"type": "string"}, "selector": {"type": "string"}},
         "required": ["page_id", "selector"], "additionalProperties": False},
        click, (ToolEffect.BROWSER, ToolEffect.NETWORK),
    )
    policy = ExecutionPolicy(
        allow_network=True, allow_browser=True, allow_destructive=True,
        max_risk=RiskLevel.CRITICAL, allowed_hosts=("example.org",),
    )
    denied = RegistryToolGateway(registry=ToolRegistry([tool]), policy=policy)
    result = asyncio.run(denied.execute(
        "browser.click", {"page_id": "p1", "selector": "button"},
        ToolContext(runtime=None, run_id="click-without-approval"),
    ))
    assert result.ok is False
    assert result.error and result.error["category"] == "permission_error"
    assert "Approval denied or unavailable" in result.error["message"]

    class Approve:
        async def request(self, **_kwargs):
            return True

    allowed = RegistryToolGateway(
        registry=ToolRegistry([tool]), policy=policy, approval=Approve(),
    )
    approved = asyncio.run(allowed.execute(
        "browser.click", {"page_id": "p1", "selector": "button"},
        ToolContext(runtime=None, run_id="click-approved"),
    ))
    assert approved.ok is True


def test_gateway_enforces_maximum_risk_before_approval() -> None:
    async def run(_input, _context):
        return {"ran": True}

    tool = SofiaTool(
        "terminal.run", "Run a command in the configured sandbox.",
        {"type": "object", "properties": {"argv": {"type": "array", "items": {"type": "string"}}},
         "required": ["argv"], "additionalProperties": False},
        run, (ToolEffect.SHELL,),
    )
    gateway = RegistryToolGateway(
        registry=ToolRegistry([tool]),
        policy=ExecutionPolicy(allow_shell=True, max_risk=RiskLevel.MEDIUM),
    )
    result = asyncio.run(gateway.execute(
        "terminal.run", {"argv": ["python", "-V"]},
        ToolContext(runtime=None, run_id="risk-ceiling"),
    ))
    assert result.ok is False
    assert result.error and result.error["category"] == "permission_error"
    assert "exceeds configured maximum" in result.error["message"]
