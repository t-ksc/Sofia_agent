import pytest

from sofia_runtime.desktop import DesktopPrincipal, create_desktop_tools
from sofia_runtime.security import ExecutionPolicy, ToolEffect, classify_tool_effects
from sofia_runtime.tools import ToolContext, ToolRegistry, RegistryToolGateway


class FakeDesktopDriver:
    def __init__(self):
        self.calls = []

    async def capture_screen(self, display_id=None):
        self.calls.append(("capture", display_id))
        return {"mime_type": "image/png", "data": "opaque-test-image"}

    async def launch_application(self, application_id, args):
        self.calls.append(("launch", application_id, args))
        return {"launched": True, "application_id": application_id}

    async def click(self, x, y, button):
        self.calls.append(("click", x, y, button))

    async def type_text(self, text):
        self.calls.append(("type", text))

    async def press_key(self, key):
        self.calls.append(("key", key))


@pytest.mark.asyncio
async def test_desktop_tools_require_host_granted_capability() -> None:
    driver = FakeDesktopDriver()
    tools = {t.name: t for t in create_desktop_tools(
        driver, DesktopPrincipal("local-user", frozenset({"screen:capture"}))
    )}
    result = await tools["desktop.screen.capture"].execute({}, ToolContext(runtime=None))
    assert result["mime_type"] == "image/png"
    with pytest.raises(PermissionError, match="input:control"):
        await tools["desktop.input.click"].execute(
            {"x": 10, "y": 20}, ToolContext(runtime=None)
        )


@pytest.mark.asyncio
async def test_desktop_input_and_app_launch_are_gateway_gated() -> None:
    driver = FakeDesktopDriver()
    principal = DesktopPrincipal(
        "local-user", frozenset({"input:control", "app:launch"})
    )
    tools = create_desktop_tools(
        driver, principal, allowed_applications=("com.example.editor",)
    )
    gateway = RegistryToolGateway(
        registry=ToolRegistry(tools),
        policy=ExecutionPolicy(
            allow_destructive=True, allow_shell=True,
            permissions={},
        ),
    )
    async def approve(**_kwargs):
        return True
    gateway.approval = type("Approval", (), {"request": staticmethod(approve)})()
    context = ToolContext(runtime=None, principal_id="local-user")
    click = await gateway.execute(
        "desktop.input.click", {"x": 5, "y": 8, "button": "left"}, context
    )
    assert click.ok
    launch = await gateway.execute(
        "desktop.app.launch",
        {"application_id": "com.example.editor", "args": ["--safe"]}, context
    )
    assert launch.ok
    assert ("click", 5, 8, "left") in driver.calls


@pytest.mark.asyncio
async def test_desktop_app_launch_is_not_available_without_host_allowlist() -> None:
    driver = FakeDesktopDriver()
    tools = {t.name: t for t in create_desktop_tools(
        driver, DesktopPrincipal("local-user", frozenset({"app:launch"}))
    )}
    with pytest.raises(PermissionError, match="allowlisted"):
        await tools["desktop.app.launch"].execute(
            {"application_id": "unknown", "args": []}, ToolContext(runtime=None)
        )


def test_desktop_effect_classification_is_conservative() -> None:
    assert ToolEffect.DESTRUCTIVE in classify_tool_effects("desktop.input.click")
    assert ToolEffect.SHELL in classify_tool_effects("desktop.app.launch")
