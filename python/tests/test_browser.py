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
    assert {tool.name for tool in tools} >= {
        "browser.open", "browser.goto", "browser.navigate", "browser.observe", "browser.close_session",
        "browser.select", "browser.scroll", "browser.press", "browser.history", "browser.screenshot",
    }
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


@pytest.mark.asyncio
async def test_browser_tool_lifecycle_uses_runtime_and_closes_session() -> None:
    from sofia_runtime.tools import ToolContext

    class Page:
        async def url(self):
            return "https://example.com/"
        async def title(self):
            return "Example"
        async def content(self):
            return "Example domain"
        async def goto(self, _url):
            return None
        async def click(self, _selector):
            return None
        async def click_at(self, _x, _y):
            self.last_click = (_x, _y)
        async def fill(self, _selector, _value):
            return None
        async def select(self, _selector, _value):
            return None
        async def scroll(self, _x, _y):
            return None
        async def press(self, _selector, _key):
            return None
        async def back(self):
            return None
        async def forward(self):
            return None
        async def reload(self):
            return None
        async def screenshot(self):
            return "cG5n"
        async def close(self):
            return None

    class Session:
        def __init__(self):
            self.closed = False
        async def new_page(self):
            return Page()
        async def close(self):
            self.closed = True

    class Runtime:
        egress_protected = True
        def __init__(self):
            self.instance = Session()
        async def launch(self):
            return self.instance

    runtime = Runtime()
    tools = {tool.name: tool for tool in create_browser_tools(runtime)}
    context = ToolContext(runtime=None, principal_id="owner-a", run_id="run-a")
    opened = await tools["browser.open"].execute({}, context)
    page_id = opened["page_id"]
    coordinate_click = await tools["browser.click"].execute(
        {"page_id": page_id, "x": 420, "y": 280}, context
    )
    assert coordinate_click["ok"] is True
    assert coordinate_click["mode"] == "coordinate"
    assert coordinate_click["x"] == 420 and coordinate_click["y"] == 280
    assert coordinate_click["pages"][0]["page_id"] == page_id
    assert coordinate_click["pages"][0]["url"] == "https://example.com/"
    assert coordinate_click["pages"][0]["title"] == "Example"
    result = await tools["browser.goto"].execute(
        {"page_id": page_id, "url": "https://example.com/"}, context
    )
    assert result == {"url": "https://example.com/", "title": "Example"}
    alias_result = await tools["browser.navigate"].execute(
        {"page_id": page_id, "url": "https://example.com/"}, context
    )
    assert alias_result == result
    observed = await tools["browser.observe"].execute({"page_id": page_id}, context)
    assert observed["content"] == "Example domain"
    await tools["browser.select"].execute({"page_id": page_id, "selector": "select", "value": "one"}, context)
    await tools["browser.scroll"].execute({"page_id": page_id, "x": 0, "y": 250}, context)
    await tools["browser.press"].execute({"page_id": page_id, "key": "Enter"}, context)
    await tools["browser.history"].execute({"page_id": page_id, "action": "back"}, context)
    await tools["browser.history"].execute({"page_id": page_id, "action": "forward"}, context)
    await tools["browser.history"].execute({"page_id": page_id, "action": "reload"}, context)
    screenshot = await tools["browser.screenshot"].execute({"page_id": page_id}, context)
    assert screenshot == {"image_base64": "cG5n", "media_type": "image/png"}
    closed = await tools["browser.close_session"].execute({}, context)
    assert closed == {"ok": True}
    assert runtime.instance.closed is True

@pytest.mark.asyncio
async def test_browser_sessions_are_isolated_by_principal_and_run() -> None:
    from sofia_runtime.tools import ToolContext

    class Page:
        async def url(self): return "https://example.com/"
        async def title(self): return "Example"
        async def content(self): return "Example"
        async def goto(self, _url): return None
        async def click(self, _selector): return None
        async def fill(self, _selector, _value): return None
        async def select(self, _selector, _value): return None
        async def scroll(self, _x, _y): return None
        async def press(self, _selector, _key): return None
        async def back(self): return None
        async def forward(self): return None
        async def reload(self): return None
        async def screenshot(self): return "cG5n"
        async def close(self): return None

    class Session:
        async def new_page(self): return Page()
        async def close(self): return None

    class Runtime:
        egress_protected = True
        async def launch(self): return Session()

    tools = {tool.name: tool for tool in create_browser_tools(Runtime())}
    owner_a = ToolContext(runtime=None, principal_id="owner-a", run_id="run-a")
    owner_b = ToolContext(runtime=None, principal_id="owner-b", run_id="run-a")
    opened = await tools["browser.open"].execute({}, owner_a)
    page_id = opened["page_id"]

    with pytest.raises(ValueError, match="Unknown browser page"):
        await tools["browser.observe"].execute({"page_id": page_id}, owner_b)

    with pytest.raises(PermissionError, match="principal and run_id"):
        await tools["browser.open"].execute({}, ToolContext(runtime=None))

    await tools["browser.close_session"].execute({}, owner_a)



@pytest.mark.asyncio
async def test_browser_coordinate_click_rejects_out_of_range_values() -> None:
    from sofia_runtime.tools import ToolContext

    class Page:
        async def url(self): return "https://example.com/"
        async def title(self): return "Example"
        async def content(self): return "Example"
        async def goto(self, _url): return None
        async def click(self, _selector): return None
        async def click_at(self, _x, _y): raise AssertionError("must reject before click")
        async def fill(self, _selector, _value): return None
        async def select(self, _selector, _value): return None
        async def scroll(self, _x, _y): return None
        async def press(self, _selector, _key): return None
        async def back(self): return None
        async def forward(self): return None
        async def reload(self): return None
        async def screenshot(self): return "cG5n"
        async def close(self): return None

    class Session:
        async def new_page(self): return Page()
        async def close(self): return None

    class Runtime:
        egress_protected = True
        async def launch(self): return Session()

    tools = {tool.name: tool for tool in create_browser_tools(Runtime())}
    context = ToolContext(runtime=None, principal_id="owner", run_id="run")
    opened = await tools["browser.open"].execute({}, context)
    with pytest.raises(ValueError, match="coordinates exceed"):
        await tools["browser.click"].execute(
            {"page_id": opened["page_id"], "x": 10_001, "y": 10}, context
        )


@pytest.mark.asyncio
async def test_browser_click_rejects_ambiguous_selector_and_coordinates() -> None:
    from sofia_runtime.tools import ToolContext

    class Page:
        async def url(self): return "https://example.com/"
        async def title(self): return "Example"
        async def content(self): return "Example"
        async def goto(self, _url): return None
        async def click(self, _selector): raise AssertionError("must reject before click")
        async def click_at(self, _x, _y): raise AssertionError("must reject before click")
        async def fill(self, _selector, _value): return None
        async def select(self, _selector, _value): return None
        async def scroll(self, _x, _y): return None
        async def press(self, _selector, _key): return None
        async def back(self): return None
        async def forward(self): return None
        async def reload(self): return None
        async def screenshot(self): return "cG5n"
        async def close(self): return None

    class Session:
        async def new_page(self): return Page()
        async def close(self): return None

    class Runtime:
        egress_protected = True
        async def launch(self): return Session()

    tools = {tool.name: tool for tool in create_browser_tools(Runtime())}
    context = ToolContext(runtime=None, principal_id="owner", run_id="run")
    opened = await tools["browser.open"].execute({}, context)
    with pytest.raises(ValueError, match="not both"):
        await tools["browser.click"].execute(
            {"page_id": opened["page_id"], "selector": "button.submit", "x": 20, "y": 30},
            context,
        )
    with pytest.raises(ValueError, match="both x and y"):
        await tools["browser.click"].execute(
            {"page_id": opened["page_id"], "x": 20}, context,
        )
