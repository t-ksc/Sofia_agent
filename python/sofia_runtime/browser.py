"""Browser tool adapter with fail-closed egress requirements.

A concrete browser engine must be injected by the host. The adapter never
launches an unrestricted browser or silently falls back to direct networking.
"""
from __future__ import annotations

import ipaddress
import uuid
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
    async def click_at(self, x: int, y: int) -> None: ...
    async def hover(self, selector: str) -> None: ...
    async def wait_for(self, selector: str, timeout_ms: int) -> None: ...
    async def fill(self, selector: str, value: str) -> None: ...
    async def select(self, selector: str, value: str) -> None: ...
    async def scroll(self, x: int, y: int) -> None: ...
    async def press(self, selector: str, key: str) -> None: ...
    async def back(self) -> None: ...
    async def forward(self) -> None: ...
    async def reload(self) -> None: ...
    async def screenshot(self) -> str: ...
    async def download(self, selector: str) -> dict[str, str]: ...
    async def upload(self, selector: str, filename: str, content_base64: str) -> None: ...
    async def close(self) -> None: ...


class BrowserSession(Protocol):
    async def new_page(self) -> BrowserPage: ...
    async def list_pages(self) -> list[BrowserPage]: ...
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
        page_id = str(uuid.uuid4())
        assert self.pages is not None
        self.pages[page_id] = page
        return {"page_id": page_id, "url": await page.url()}

    def page(self, page_id: str) -> BrowserPage:
        assert self.pages is not None
        page = self.pages.get(page_id)
        if page is None:
            raise ValueError("Unknown browser page")
        return page

    async def refresh_pages(self) -> list[dict[str, str]]:
        assert self.pages is not None
        list_pages = getattr(self.session, "list_pages", None)
        if self.session is not None and callable(list_pages):
            known = {
                id(getattr(page, "_page", page))
                for page in self.pages.values()
            }
            for page in await list_pages():
                identity = id(getattr(page, "_page", page))
                if identity not in known:
                    self.pages[str(uuid.uuid4())] = page
                    known.add(identity)
        result = []
        for page_id, page in list(self.pages.items()):
            try:
                result.append({"page_id": page_id, "url": await page.url(),
                               "title": await page.title()})
            except Exception:
                # Closed popup pages are pruned; other live pages remain usable.
                self.pages.pop(page_id, None)
        return result

    async def close(self) -> None:
        if self.session is not None:
            await self.session.close()
        self.session = None
        if self.pages is not None:
            self.pages.clear()


def create_browser_tools(runtime: BrowserRuntime) -> list[SofiaTool]:
    """Create principal/run-isolated browser tools behind the normal ToolGateway."""
    states: dict[tuple[str, str], BrowserToolSession] = {}

    def state_for(context: ToolContext, *, create: bool = False) -> BrowserToolSession:
        principal = (context.principal_id or "").strip()
        run_id = context.run_id.strip()
        if not principal or not run_id:
            raise PermissionError("Browser tools require an authenticated principal and run_id")
        key = (principal, run_id)
        state = states.get(key)
        if state is None and create:
            state = BrowserToolSession(runtime)
            states[key] = state
        if state is None:
            raise ValueError("Browser session is not open for this run")
        return state

    async def open_page(input: dict[str, Any], context: ToolContext) -> Any:
        state = state_for(context, create=True)
        result = await state.open()
        target = input.get("url")
        if target:
            page = state.page(result["page_id"])
            await page.goto(validate_public_http_url(target))
            result.update({"url": await page.url(), "title": await page.title()})
        return result

    async def list_pages(_input: dict[str, Any], context: ToolContext) -> Any:
        state = state_for(context)
        pages = await state.refresh_pages()
        return {"pages": pages, "count": len(pages)}

    async def navigate(input: dict[str, Any], context: ToolContext) -> Any:
        target = validate_public_http_url(input["url"])
        page = state_for(context).page(input["page_id"])
        await page.goto(target)
        return {"url": await page.url(), "title": await page.title()}

    async def observe(input: dict[str, Any], context: ToolContext) -> Any:
        page = state_for(context).page(input["page_id"])
        return {"url": await page.url(), "title": await page.title(),
                "content": (await page.content())[:100_000]}

    async def click(input: dict[str, Any], context: ToolContext) -> Any:
        page = state_for(context).page(input["page_id"])
        has_selector = "selector" in input
        has_x, has_y = "x" in input, "y" in input
        if has_selector and (has_x or has_y):
            raise ValueError("Choose either selector or coordinates, not both")
        if has_selector:
            await page.click(input["selector"])
            state = state_for(context)
            pages = await state.refresh_pages()
            return {"ok": True, "mode": "selector", "pages": pages}
        if has_x != has_y:
            raise ValueError("Coordinate click requires both x and y")
        x, y = input.get("x"), input.get("y")
        if not isinstance(x, int) or isinstance(x, bool) or not isinstance(y, int) or isinstance(y, bool):
            raise ValueError("Coordinate click requires integer x and y")
        if x < 0 or y < 0 or x > 10_000 or y > 10_000:
            raise ValueError("Browser click coordinates exceed the allowed range")
        await page.click_at(x, y)
        state = state_for(context)
        pages = await state.refresh_pages()
        return {"ok": True, "mode": "coordinate", "x": x, "y": y, "pages": pages}

    async def hover(input: dict[str, Any], context: ToolContext) -> Any:
        await state_for(context).page(input["page_id"]).hover(input["selector"])
        return {"ok": True}

    async def wait_for(input: dict[str, Any], context: ToolContext) -> Any:
        timeout_ms = input.get("timeout_ms", 10_000)
        if not isinstance(timeout_ms, int) or isinstance(timeout_ms, bool) or not 1 <= timeout_ms <= 30_000:
            raise ValueError("Browser wait timeout must be between 1 and 30000 milliseconds")
        await state_for(context).page(input["page_id"]).wait_for(input["selector"], timeout_ms)
        return {"ok": True, "selector": input["selector"], "timeout_ms": timeout_ms}

    async def fill(input: dict[str, Any], context: ToolContext) -> Any:
        await state_for(context).page(input["page_id"]).fill(input["selector"], input["text"])
        return {"ok": True}

    async def select(input: dict[str, Any], context: ToolContext) -> Any:
        await state_for(context).page(input["page_id"]).select(input["selector"], input["value"])
        return {"ok": True}

    async def scroll(input: dict[str, Any], context: ToolContext) -> Any:
        x, y = int(input.get("x", 0)), int(input.get("y", 500))
        if abs(x) > 10_000 or abs(y) > 10_000:
            raise ValueError("Browser scroll distance exceeds the allowed range")
        await state_for(context).page(input["page_id"]).scroll(x, y)
        return {"ok": True, "x": x, "y": y}

    async def press(input: dict[str, Any], context: ToolContext) -> Any:
        await state_for(context).page(input["page_id"]).press(input.get("selector", "body"), input["key"])
        return {"ok": True}

    async def history_action(input: dict[str, Any], context: ToolContext) -> Any:
        page = state_for(context).page(input["page_id"])
        action = input["action"]
        if action == "back":
            await page.back()
        elif action == "forward":
            await page.forward()
        else:
            await page.reload()
        return {"ok": True, "url": await page.url()}

    async def download(input: dict[str, Any], context: ToolContext) -> Any:
        result = await state_for(context).page(input["page_id"]).download(input["selector"])
        import base64
        raw = base64.b64decode(result["content_base64"], validate=True)
        if len(raw) > 10 * 1024 * 1024:
            raise ValueError("Browser download exceeds the 10 MiB tool limit")
        save_path = input.get("save_path")
        if save_path:
            workspace = context.runtime
            if workspace is None or not hasattr(workspace, "write_bytes"):
                raise RuntimeError("Workspace file transfer is unavailable in this runtime")
            saved = await workspace.write_bytes(save_path, raw)
            return {"filename": result["filename"], "saved": saved, "size_bytes": len(raw)}
        return {**result, "content_base64": base64.b64encode(raw).decode("ascii"), "size_bytes": len(raw)}

    async def upload(input: dict[str, Any], context: ToolContext) -> Any:
        import base64
        import re
        filename = input["filename"].replace("\\\\", "/").split("/")[-1]
        if not filename or filename in {".", ".."} or not re.fullmatch(r"[\\w. -]{1,180}", filename):
            raise ValueError("Upload filename contains unsupported characters")
        workspace_path = input.get("workspace_path")
        if workspace_path:
            workspace = context.runtime
            if workspace is None or not hasattr(workspace, "read_bytes"):
                raise RuntimeError("Workspace file transfer is unavailable in this runtime")
            raw = await workspace.read_bytes(workspace_path, max_bytes=10 * 1024 * 1024)
            content_base64 = base64.b64encode(raw).decode("ascii")
        else:
            content_base64 = input.get("content_base64", "")
            raw = base64.b64decode(content_base64, validate=True)
        if len(raw) > 10 * 1024 * 1024:
            raise ValueError("Browser upload exceeds the 10 MiB tool limit")
        await state_for(context).page(input["page_id"]).upload(input["selector"], filename, content_base64)
        return {"ok": True, "filename": filename, "size_bytes": len(raw),
                "source": "workspace" if workspace_path else "inline"}

    async def screenshot(input: dict[str, Any], context: ToolContext) -> Any:
        return {"image_base64": await state_for(context).page(input["page_id"]).screenshot(), "media_type": "image/png"}

    async def close_page(input: dict[str, Any], context: ToolContext) -> Any:
        page = state_for(context).page(input["page_id"])
        await page.close()
        state = state_for(context)
        assert state.pages is not None
        del state.pages[input["page_id"]]
        return {"ok": True}

    async def close_session(_input: dict[str, Any], context: ToolContext) -> Any:
        principal = (context.principal_id or "").strip()
        run_id = context.run_id.strip()
        if not principal or not run_id:
            raise PermissionError("Browser tools require an authenticated principal and run_id")
        key = (principal, run_id)
        state = states.get(key)
        if state is None:
            return {"ok": True, "already_closed": True}
        try:
            await state.close()
        finally:
            states.pop(key, None)
        return {"ok": True}


    def schema(properties: dict[str, Any], required: list[str] | None = None) -> dict[str, Any]:
        return {"type": "object", "properties": properties, "required": required or [],
                "additionalProperties": False}

    page_id = {"type": "string", "minLength": 1, "maxLength": 128}
    selector = {"type": "string", "minLength": 1, "maxLength": 2048}
    return [
        SofiaTool("browser.open", "Open an isolated browser page, optionally navigating to a public URL.",
                  schema({"url": {"type": "string", "minLength": 1, "maxLength": 8192}}),
                  open_page, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.pages", "List all open pages in the current isolated browser session.",
                  schema({}), list_pages, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.goto", "Navigate a browser page to a public HTTP(S) URL.",
                  schema({"page_id": page_id, "url": {"type": "string", "minLength": 1, "maxLength": 8192}},
                         ["page_id", "url"]), navigate, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.navigate", "Compatibility alias for browser.goto.",
                  schema({"page_id": page_id, "url": {"type": "string", "minLength": 1, "maxLength": 8192}},
                         ["page_id", "url"]), navigate, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.observe", "Read the current page URL, title and bounded text content.",
                  schema({"page_id": page_id}, ["page_id"]), observe, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.click", "Click either a selector or a viewport coordinate on the current browser page.",
                  {"type": "object", "properties": {"page_id": page_id, "selector": selector,
                    "x": {"type": "integer", "minimum": 0, "maximum": 10000},
                    "y": {"type": "integer", "minimum": 0, "maximum": 10000}},
                   "required": ["page_id"], "additionalProperties": False,
                   "oneOf": [
                     {"required": ["selector"], "not": {"anyOf": [{"required": ["x"]}, {"required": ["y"]}]}},
                     {"required": ["x", "y"], "not": {"required": ["selector"]}}
                   ]},
                  click, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.hover", "Move the pointer over a page element, triggering hover menus and controls.",
                  schema({"page_id": page_id, "selector": selector}, ["page_id", "selector"]),
                  hover, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.wait", "Wait for a page element to become visible before continuing.",
                  schema({"page_id": page_id, "selector": selector,
                          "timeout_ms": {"type": "integer", "minimum": 1, "maximum": 30000}},
                         ["page_id", "selector"]), wait_for, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.fill", "Fill a form field on the current browser page.",
                  schema({"page_id": page_id, "selector": selector,
                          "text": {"type": "string", "maxLength": 20_000}},
                         ["page_id", "selector", "text"]), fill, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.select", "Select an option in a page select control.",
                  schema({"page_id": page_id, "selector": selector, "value": {"type": "string", "maxLength": 4096}},
                         ["page_id", "selector", "value"]), select, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.scroll", "Scroll the current page by a bounded pixel distance.",
                  schema({"page_id": page_id, "x": {"type": "integer"}, "y": {"type": "integer"}},
                         ["page_id"]), scroll, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.press", "Press a keyboard key on a page element.",
                  schema({"page_id": page_id, "selector": selector, "key": {"type": "string", "minLength": 1, "maxLength": 64}},
                         ["page_id", "key"]), press, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.history", "Navigate browser history back, forward, or reload.",
                  schema({"page_id": page_id, "action": {"type": "string", "enum": ["back", "forward", "reload"]}},
                         ["page_id", "action"]), history_action, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.download", "Download a file from a page link or button; returns bounded base64 content.",
                  schema({"page_id": page_id, "selector": selector,
                          "save_path": {"type": "string", "minLength": 1, "maxLength": 1024}},
                         ["page_id", "selector"]),
                  download, (ToolEffect.BROWSER, ToolEffect.NETWORK, ToolEffect.READ, ToolEffect.WRITE)),
        SofiaTool("browser.upload", "Upload a bounded base64 file to a page file input.",
                  schema({"page_id": page_id, "selector": selector,
                          "filename": {"type": "string", "minLength": 1, "maxLength": 180},
                          "content_base64": {"type": "string", "maxLength": 14_000_000},
                          "workspace_path": {"type": "string", "minLength": 1, "maxLength": 1024}},
                         ["page_id", "selector", "filename"]),
                  upload, (ToolEffect.BROWSER, ToolEffect.NETWORK, ToolEffect.WRITE)),
        SofiaTool("browser.screenshot", "Capture the current browser page as a PNG image.",
                  schema({"page_id": page_id}, ["page_id"]), screenshot, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.close", "Close a browser page.",
                  schema({"page_id": page_id}, ["page_id"]), close_page, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
        SofiaTool("browser.close_session", "Close the browser session and all pages.",
                  schema({}), close_session, (ToolEffect.BROWSER, ToolEffect.NETWORK)),
    ]



class PlaywrightPage:
    """Small async Playwright page adapter; browser networking is proxy-only."""

    def __init__(self, page: Any) -> None:
        self._page = page

    async def url(self) -> str:
        return self._page.url

    async def title(self) -> str:
        return await self._page.title()

    async def content(self) -> str:
        return await self._page.locator("body").inner_text(timeout=10_000)

    async def goto(self, url: str) -> None:
        await self._page.goto(url, wait_until="domcontentloaded", timeout=30_000)

    async def click(self, selector: str) -> None:
        await self._page.locator(selector).click(timeout=15_000)

    async def click_at(self, x: int, y: int) -> None:
        await self._page.mouse.click(x, y)

    async def hover(self, selector: str) -> None:
        await self._page.locator(selector).hover(timeout=15_000)

    async def wait_for(self, selector: str, timeout_ms: int) -> None:
        await self._page.locator(selector).wait_for(state="visible", timeout=timeout_ms)

    async def fill(self, selector: str, value: str) -> None:
        await self._page.locator(selector).fill(value, timeout=15_000)

    async def select(self, selector: str, value: str) -> None:
        await self._page.locator(selector).select_option(value, timeout=15_000)

    async def scroll(self, x: int, y: int) -> None:
        await self._page.mouse.wheel(x, y)

    async def press(self, selector: str, key: str) -> None:
        await self._page.locator(selector).press(key, timeout=15_000)

    async def back(self) -> None:
        await self._page.go_back(wait_until="domcontentloaded", timeout=30_000)

    async def forward(self) -> None:
        await self._page.go_forward(wait_until="domcontentloaded", timeout=30_000)

    async def reload(self) -> None:
        await self._page.reload(wait_until="domcontentloaded", timeout=30_000)

    async def download(self, selector: str) -> dict[str, str]:
        import base64
        async with self._page.expect_download(timeout=30_000) as pending:
            await self._page.locator(selector).click(timeout=15_000)
        download = await pending.value
        path = await download.path()
        if path is None:
            raise RuntimeError("Browser download did not produce a local file")
        from pathlib import Path
        raw = Path(path).read_bytes()
        if len(raw) > 10 * 1024 * 1024:
            raise ValueError("Browser download exceeds the 10 MiB tool limit")
        return {"filename": download.suggested_filename,
                "content_base64": base64.b64encode(raw).decode("ascii")}

    async def upload(self, selector: str, filename: str, content_base64: str) -> None:
        import base64
        await self._page.locator(selector).set_input_files({
            "name": filename, "mimeType": "application/octet-stream",
            "buffer": base64.b64decode(content_base64, validate=True),
        }, timeout=15_000)

    async def screenshot(self) -> str:
        import base64
        image = await self._page.screenshot(type="png")
        return base64.b64encode(image).decode("ascii")

    async def close(self) -> None:
        await self._page.close()


class PlaywrightSession:
    def __init__(self, playwright: Any, browser: Any, context: Any) -> None:
        self._playwright = playwright
        self._browser = browser
        self._context = context

    async def new_page(self) -> BrowserPage:
        return PlaywrightPage(await self._context.new_page())

    async def list_pages(self) -> list[BrowserPage]:
        return [PlaywrightPage(page) for page in self._context.pages if not page.is_closed()]

    async def close(self) -> None:
        try:
            await self._context.close()
        finally:
            try:
                await self._browser.close()
            finally:
                await self._playwright.stop()


class PlaywrightBrowserRuntime:
    """Launch Playwright only through a host-provided SSRF-resistant proxy.

    `egress_proxy_verified` is an explicit deployment assertion: the proxy must
    validate every destination, DNS answer, redirect, and CONNECT target, and
    pin the resolved IP to the upstream connection. This class does not create
    or claim to verify the proxy itself.
    """

    def __init__(self, *, proxy_url: str, egress_proxy_verified: bool = False,
                 headless: bool = True) -> None:
        self.proxy_url = proxy_url.strip()
        self.egress_protected = bool(self.proxy_url) and egress_proxy_verified
        self.headless = headless

    async def launch(self) -> BrowserSession:
        if not self.egress_protected:
            raise PermissionError("A verified SSRF-resistant browser egress proxy is required")
        try:
            from playwright.async_api import async_playwright
        except ImportError as exc:
            raise RuntimeError(
                "Playwright is not installed. Install the optional browser dependencies."
            ) from exc
        playwright = await async_playwright().start()
        browser = None
        context = None
        try:
            browser = await playwright.chromium.launch(
                headless=self.headless,
                proxy={"server": self.proxy_url},
                args=["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            context = await browser.new_context()
            await context.route("**/*", self._guard_request)
            return PlaywrightSession(playwright, browser, context)
        except Exception:
            if context is not None:
                await context.close()
            if browser is not None:
                await browser.close()
            await playwright.stop()
            raise

    @staticmethod
    async def _guard_request(route: Any) -> None:
        try:
            validate_public_http_url(route.request.url)
        except ValueError:
            await route.abort("blockedbyclient")
            return
        await route.continue_()
