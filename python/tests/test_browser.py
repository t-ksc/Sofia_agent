import asyncio

import pytest

from sofia_runtime.browser import create_browser_tools, validate_public_http_url
from sofia_runtime.security import ToolEffect


@pytest.mark.parametrize("url", [
    "https://example.com/path", "http://8.8.8.8/",
])
def test_browser_url_policy_accepts_public_http_urls(url: str) -> None:
    assert validate_public_http_url(url) == url


@pytest.mark.parametrize("url", [
    "file:///etc/passwd", "javascript:alert(1)", "data:text/plain,x",
    "https://user:pass@example.com", "http://localhost", "http://service.local",
    "http://169.254.169.254/latest/meta-data", "http://127.0.0.1",
    "http://10.0.0.1", "http://192.168.1.1", "http://example.com:8080",
])
def test_browser_url_policy_rejects_unsafe_urls(url: str) -> None:
    with pytest.raises(ValueError):
        validate_public_http_url(url)


def test_browser_tools_are_network_effects_and_fail_closed_without_proxy() -> None:
    class Runtime:
        egress_protected = False
        async def launch(self):
            raise AssertionError("must not launch without protected egress")

    tools = create_browser_tools(Runtime())
    assert {tool.name for tool in tools} >= {"browser.open", "browser.goto", "browser.observe", "browser.close_session"}
    assert all(tool.effects == (ToolEffect.BROWSER, ToolEffect.NETWORK) for tool in tools)

    async def check():
        result = await tools[0].execute({}, None)
        return result

    with pytest.raises(PermissionError, match="egress proxy"):
        asyncio.run(check())



def test_playwright_runtime_requires_verified_proxy_before_import_or_launch() -> None:
    from sofia_runtime.browser import PlaywrightBrowserRuntime

    runtime = PlaywrightBrowserRuntime(proxy_url="", egress_proxy_verified=True)
    assert runtime.egress_protected is False

    async def check():
        await runtime.launch()

    with pytest.raises(PermissionError, match="verified"):
        asyncio.run(check())


def test_playwright_runtime_marks_only_explicitly_verified_proxy_as_protected() -> None:
    from sofia_runtime.browser import PlaywrightBrowserRuntime

    assert PlaywrightBrowserRuntime(
        proxy_url="http://127.0.0.1:3128", egress_proxy_verified=True
    ).egress_protected
    assert not PlaywrightBrowserRuntime(
        proxy_url="http://127.0.0.1:3128", egress_proxy_verified=False
    ).egress_protected
