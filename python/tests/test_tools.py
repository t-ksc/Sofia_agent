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
