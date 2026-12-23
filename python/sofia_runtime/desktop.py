"""Opt-in desktop host adapters for Python Sofia.

The host supplies the native driver and a principal resolved from authenticated
local pairing. These tools never create desktop authority from model input.
All side effects still pass through RegistryToolGateway approvals and policy.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Protocol

from .security import ToolEffect
from .tools import SofiaTool, ToolContext


class DesktopDriver(Protocol):
    async def capture_screen(self, display_id: str | None = None) -> dict[str, Any]: ...
    async def launch_application(self, application_id: str, args: list[str]) -> dict[str, Any]: ...
    async def click(self, x: int, y: int, button: str) -> None: ...
    async def type_text(self, text: str) -> None: ...
    async def press_key(self, key: str) -> None: ...


@dataclass(frozen=True, slots=True)
class DesktopPrincipal:
    id: str
    capabilities: frozenset[str]


@dataclass(frozen=True, slots=True)
class DesktopLimits:
    max_text_length: int = 20_000
    max_application_args: int = 32
    max_coordinate: int = 100_000


def _require(principal: DesktopPrincipal, capability: str) -> None:
    if not principal.id.strip() or capability not in principal.capabilities:
        raise PermissionError(f"Desktop principal is not permitted to use {capability}")


def create_desktop_tools(
    driver: DesktopDriver,
    principal: DesktopPrincipal,
    *,
    allowed_applications: tuple[str, ...] = (),
    limits: DesktopLimits = DesktopLimits(),
) -> list[SofiaTool]:
    """Create explicit desktop tools for one authenticated local principal."""
    async def capture(args: dict[str, Any], _ctx: ToolContext) -> Any:
        _require(principal, "screen:capture")
        display_id = args.get("display_id")
        return await driver.capture_screen(display_id)

    async def launch(args: dict[str, Any], _ctx: ToolContext) -> Any:
        _require(principal, "app:launch")
        app_id, app_args = args["application_id"], args.get("args", [])
        if app_id not in allowed_applications:
            raise PermissionError("Application is not allowlisted by the local desktop host")
        if len(app_args) > limits.max_application_args:
            raise ValueError("Too many application arguments")
        return await driver.launch_application(app_id, app_args)

    async def click(args: dict[str, Any], _ctx: ToolContext) -> Any:
        _require(principal, "input:control")
        x, y = args["x"], args["y"]
        if not (0 <= x <= limits.max_coordinate and 0 <= y <= limits.max_coordinate):
            raise ValueError("Desktop coordinates exceed configured bounds")
        await driver.click(x, y, args.get("button", "left"))
        return {"ok": True}

    async def type_text(args: dict[str, Any], _ctx: ToolContext) -> Any:
        _require(principal, "input:control")
        value = args["text"]
        if len(value) > limits.max_text_length:
            raise ValueError("Desktop text exceeds configured limit")
        await driver.type_text(value)
        return {"ok": True}

    async def press_key(args: dict[str, Any], _ctx: ToolContext) -> Any:
        _require(principal, "input:control")
        key = args["key"]
        if len(key) > 64 or not key:
            raise ValueError("Invalid desktop key")
        await driver.press_key(key)
        return {"ok": True}

    obj = lambda properties, required=(): {
        "type": "object", "properties": properties,
        "required": list(required), "additionalProperties": False,
    }
    string = lambda max_length=None: {
        "type": "string", **({"maxLength": max_length} if max_length else {}),
    }
    return [
        SofiaTool("desktop.screen.capture", "Capture a screen through the trusted local desktop host.",
                  obj({"display_id": string(128)}), capture, (ToolEffect.READ,)),
        SofiaTool("desktop.app.launch", "Launch a locally allowlisted application.",
                  obj({"application_id": string(256),
                       "args": {"type": "array", "items": string(2048)}},
                      ("application_id",)), launch,
                  (ToolEffect.SHELL, ToolEffect.DESTRUCTIVE)),
        SofiaTool("desktop.input.click", "Click a screen coordinate through the local desktop host.",
                  obj({"x": {"type": "integer"}, "y": {"type": "integer"},
                       "button": {"type": "string", "enum": ["left", "right", "middle"]}},
                      ("x", "y")), click, (ToolEffect.DESTRUCTIVE,)),
        SofiaTool("desktop.input.type_text", "Type text through the local desktop host.",
                  obj({"text": string(limits.max_text_length)}, ("text",)), type_text,
                  (ToolEffect.DESTRUCTIVE,)),
        SofiaTool("desktop.input.press_key", "Press a key through the local desktop host.",
                  obj({"key": string(64)}, ("key",)), press_key,
                  (ToolEffect.DESTRUCTIVE,)),
    ]
