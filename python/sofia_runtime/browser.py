"""Browser tool adapter with fail-closed egress requirements.

A concrete browser engine must be injected by the host. The adapter never
launches an unrestricted browser or silently falls back to direct networking.
"""
from __future__ import annotations

import asyncio
import ipaddress
from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import urlsplit

from .security import ToolEffect
from .tools import SofiaTool, ToolContext


class BrowserPage(Protocol):
    async def url(self) -> str: ...
    async def title(self) -> str: ...
    async def content(self) -> str: ...
    async def goto(self, url: str) -> None: ...
    async def click(self, selector: str) -> None: ...
    async def fill(self, selector: str, value: str) -> None: ...
    async def close(self) -> None: ...


class BrowserSession(Protocol):
    async def new_page(self) -> BrowserPage: ...
    async def close(self) -> None: ...


class BrowserRuntime(Protocol):
    # The host must attest that all browser requests and redirects are routed
    # through an SSRF-resistant egress proxy, not merely validate the first URL.
    egress_protected: bool

    async def launch(self) -> BrowserSession: ...


def validate_public_http_url(value: str) -> str:
    """Reject unsafe URL forms and literal non-public IP destinations.

    DNS resolution and redirect validation belong to the injected egress
    proxy, which must pin validated DNS answers at connection time.
    """
    try:
        parsed = urlsplit(value)
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Browser URL is malformed") from exc
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("Browser navigation requires an HTTP(S) URL")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("Browser URL credentials are not allowed")
    if port not in {None, 80 if parsed.scheme == "http" else 443}:
        raise ValueError("Browser navigation only allows standard HTTP(S) ports")
    host = parsed.hostname.rstrip(".").lower()
    if host in {"localhost", "metadata", "metadata.google.internal"} or host.endswith(
        (".localhost", ".local", ".internal", ".test", ".example", ".invalid")
    ):
        raise ValueError("Browser navigation to local or reserved hosts is blocked")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return value
    if not address.is_global:
        raise ValueError("Browser navigation to private or non-public IPs is blocked")
    return value


@dataclass(slots=True)
class BrowserToolSession:
    runtime: BrowserRuntime
    session: BrowserSession | None = None
    pages: dict[str, BrowserPage] | None = None

    def __post_init__(self) -> None:
        if self.pages is None:
            self.pages = {}

    async def open(self) -> dict[str, str]:
        if not self.runtime.egress_protected:
            raise PermissionError("Browser runtime requires an SSRF-resistant egress proxy")
        if self.session is None:
            self.session = await self.runtime.launch()
        page = await self.session.new_page()
        page_id = str(id(page))
        assert self.pages is not None
        self.pages[page_id] = page
        return {"page_id": page_id, "url": await page.url()}

    def page(self, page_id: str) -> BrowserPage:
        assert self.pages is not None
        page = self.pages.get(page_id)
        if page is None:
            raise ValueError("Unknown browser page")
        return page

    async def close(self) -> None:
        if self.session is not None:
            await self.session.close()
        self.session = None
        if self.pages is not None:
            self.pages.clear()


def create_browser_tools(runtime: BrowserRuntime) -> list[SofiaTool]:
    """Create run-scoped browser tools; all calls still pass through ToolGateway."""
    state = BrowserToolSession(runtime)

    async def open_page(_input: dict[str, Any], _context: ToolContext) -> Any:
        return await state.open()

    async def navigate(input: dict[str, Any], _context: ToolContext) -> Any:
        target = validate_public_http_url(input["url"])
        page = state.page(input["page_id"])
        await page.goto(target)
        return {"url": await page.url(), "title": await page.title()}

    async def observe(input: dict[str, Any], _context: ToolContext) -> Any:
        page = state.page(input["page_id"])
        return {"url": await page.url(), "title": await page.title(),
                "content": (await page.content())[:100_000]}

    async def click(input: dict[str, Any], _context: ToolContext) -> Any:
        await state.page(input["page_id"]).click(input["selector"])
        return {"ok": True}

    async def fill(input: dict[str, Any], _context: ToolContext) -> Any:
        await state.page(input["page_id"]).fill(input["selector"], input["text"])
        return {"ok": True}

    async def close_page(input: dict[str, Any], _context: ToolContext) -> Any:
        page = state.page(input["page_id"])
        await page.close()
        assert state.pages is not None
        del state.pages[input["page_id"]]
        return {"ok": True}

    def schema(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
        return {"type": "object", "properties": properties, "required": required or [],
                "additionalProperties": False}

    page_id = {"type": "string", "minLength": 1, "maxLength": 128}
    selector = {"type": "string", "minLength": 1, "maxLength": 2048}
    return [
        SofiaTool("browser.open", "Open an isolated browser page through protected egress.",
                  schema({}), open_page, (ToolEffect.NETWORK,)),
        SofiaTool("browser.goto", "Navigate a browser page to a public HTTP(S) URL.",
                  schema({"page_id": page_id, "url": {"type": "string", "minLength": 1, "maxLength": 8192}},
                         ["page_id", "url"]), navigate, (ToolEffect.NETWORK,)),
        SofiaTool("browser.observe", "Read the current page URL, title and bounded text content.",
                  schema({"page_id": page_id}, ["page_id"]), observe, (ToolEffect.NETWORK,)),
        SofiaTool("browser.click", "Click a selector on the current browser page.",
                  schema({"page_id": page_id, "selector": selector}, ["page_id", "selector"]),
                  click, (ToolEffect.NETWORK,)),
        SofiaTool("browser.fill", "Fill a form field on the current browser page.",
                  schema({"page_id": page_id, "selector": selector,
                          "text": {"type": "string", "maxLength": 20_000}},
                         ["page_id", "selector", "text"]), fill, (ToolEffect.NETWORK,)),
        SofiaTool("browser.close", "Close a browser page.",
                  schema({"page_id": page_id}, ["page_id"]), close_page, (ToolEffect.NETWORK,)),
    ]


async def close_browser_tools(tools: list[SofiaTool]) -> None:
    """Explicit host cleanup hook for the run-scoped browser session."""
    if not tools:
        return
    # The factory attaches its private state to each callback closure; the host
    # should retain the returned tools for the lifetime of the Brain run.
    for tool in tools:
        if asyncio.iscoroutinefunction(tool.execute):
            continue
