"""Python parity layer for Sofia's centralized tool-effect and execution policy.

Unknown tools are privileged by default. Declared effects may add restrictions but
cannot downgrade reserved Sofia namespaces.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Mapping, Sequence
from urllib.parse import urlsplit


class ToolEffect(StrEnum):
    READ = "read"
    WRITE = "write"
    SHELL = "shell"
    NETWORK = "network"
    BROWSER = "browser"
    DESTRUCTIVE = "destructive"


class RiskLevel(StrEnum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"


RISK_RANK = {RiskLevel.LOW: 0, RiskLevel.MEDIUM: 1, RiskLevel.HIGH: 2, RiskLevel.CRITICAL: 3}


@dataclass(frozen=True, slots=True)
class ToolPermission:
    allow: bool | None = None
    require_approval: bool = False
    max_risk: RiskLevel | None = None


@dataclass(frozen=True, slots=True)
class ExecutionPolicy:
    allow_tools: bool = True
    allow_network: bool = False
    allow_shell: bool = False
    allow_file_write: bool = True
    allow_browser: bool = False
    allow_destructive: bool = False
    max_risk: RiskLevel = RiskLevel.HIGH
    max_steps: int = 50
    max_tool_calls_per_step: int = 16
    blocked_paths: tuple[str, ...] = (".env", ".git", "node_modules", ".sofia/secrets")
    allowed_hosts: tuple[str, ...] = ()
    permissions: Mapping[str, ToolPermission] = field(default_factory=dict)


def classify_tool_effects(name: str) -> tuple[ToolEffect, ...]:
    if name in {"browser.click", "browser.fill", "browser.submit"}:
        return (ToolEffect.BROWSER, ToolEffect.NETWORK, ToolEffect.DESTRUCTIVE)
    if name in {"browser.goto", "browser.navigate"}:
        return (ToolEffect.NETWORK, ToolEffect.READ)
    if name in {"browser.open", "browser.observe", "browser.screenshot", "browser.close"}:
        return (ToolEffect.READ,)
    if name.startswith("browser."):
        return (ToolEffect.BROWSER, ToolEffect.NETWORK)
    if name in {"desktop.system.discover", "desktop.workspace.list_files",
                "desktop.workspace.read_file", "desktop.screen.capture",
                "workspace.read_file", "workspace.list_files", "workspace.search",
                "git.diff", "project.verify"}:
        return (ToolEffect.READ,)
    if name in {"desktop.workspace.write_file", "workspace.write_file", "workspace.apply_patch"}:
        return (ToolEffect.WRITE,)
    if name in {"desktop.process.run", "terminal.run"}:
        return (ToolEffect.SHELL, ToolEffect.NETWORK)
    if name == "desktop.app.launch":
        return (ToolEffect.SHELL, ToolEffect.DESTRUCTIVE)
    if name in {"desktop.input.click", "desktop.input.type_text", "desktop.input.press_key"}:
        return (ToolEffect.DESTRUCTIVE,)
    if name == "git.run":
        return (ToolEffect.READ, ToolEffect.WRITE, ToolEffect.SHELL, ToolEffect.NETWORK)
    return (ToolEffect.DESTRUCTIVE,)


def effective_tool_effects(name: str, declared: Sequence[ToolEffect] | None = None) -> tuple[ToolEffect, ...]:
    """Merge inferred and declared effects; plugin metadata can never reduce risk."""
    inferred = classify_tool_effects(name)
    if declared is None:
        return inferred
    return tuple(dict.fromkeys((*inferred, *declared)))


def load_policy_from_env(environ: Mapping[str, str] | None = None) -> ExecutionPolicy:
    env = os.environ if environ is None else environ

    def boolean(key: str, default: bool) -> bool:
        raw = env.get(key)
        return default if raw is None else raw.strip().lower() == "true"

    def positive_int(key: str, default: int, maximum: int) -> int:
        try:
            value = int(env.get(key, str(default)))
        except (TypeError, ValueError):
            return default
        return min(value, maximum) if value > 0 else default

    try:
        risk = RiskLevel(env.get("SOFIA_MAX_RISK", "high"))
    except ValueError:
        risk = RiskLevel.HIGH

    def csv(key: str, default: tuple[str, ...]) -> tuple[str, ...]:
        raw = env.get(key)
        return tuple(item.strip() for item in raw.split(",") if item.strip()) if raw is not None else default

    return ExecutionPolicy(
        allow_tools=boolean("SOFIA_ALLOW_TOOLS", True),
        allow_network=boolean("SOFIA_ALLOW_NETWORK", False),
        allow_shell=boolean("SOFIA_ALLOW_SHELL", False),
        allow_file_write=boolean("SOFIA_ALLOW_FILE_WRITE", True),
        allow_browser=boolean("SOFIA_ALLOW_BROWSER", False),
        allow_destructive=boolean("SOFIA_ALLOW_DESTRUCTIVE", False),
        max_risk=risk,
        max_steps=positive_int("SOFIA_MAX_STEPS", 50, 50),
        max_tool_calls_per_step=positive_int("SOFIA_MAX_TOOL_CALLS_PER_STEP", 16, 16),
        blocked_paths=csv("SOFIA_BLOCKED_PATHS", (".env", ".git", "node_modules", ".sofia/secrets")),
        allowed_hosts=tuple(host.lower() for host in csv("SOFIA_ALLOWED_HOSTS", ())),
    )


def assert_security_configuration(policy: ExecutionPolicy, environ: Mapping[str, str] | None = None) -> None:
    env = os.environ if environ is None else environ
    production = env.get("NODE_ENV") == "production" or env.get("SOFIA_ENV") == "production"
    if production and policy.allow_tools and not env.get("SOFIA_CAPABILITY_SECRET"):
        raise ValueError("SOFIA_CAPABILITY_SECRET is required in production.")
    if production and not env.get("SOFIA_AUDIT_SECRET"):
        raise ValueError("SOFIA_AUDIT_SECRET is required in production for tamper-evident audit integrity (not encryption).")
    if production and (policy.allow_network or policy.allow_browser) and not policy.allowed_hosts:
        raise ValueError("SOFIA_ALLOWED_HOSTS is required when network/browser access is enabled in production.")
    if production and policy.allow_shell:
        if env.get("SOFIA_SANDBOX_MODE") != "docker":
            raise ValueError("Production shell execution requires SOFIA_SANDBOX_MODE=docker; process mode is not an OS sandbox.")
        image = env.get("SOFIA_SANDBOX_IMAGE", "")
        import re
        if not re.fullmatch(r".+@sha256:[a-f0-9]{64}", image, flags=re.IGNORECASE):
            raise ValueError("Production shell execution requires SOFIA_SANDBOX_IMAGE pinned by an immutable sha256 digest.")


def risk_for(effects: Sequence[ToolEffect], value: Mapping[str, object]) -> RiskLevel:
    if ToolEffect.DESTRUCTIVE in effects:
        return RiskLevel.CRITICAL
    command = value.get("command", value.get("argv", value.get("args", ())))
    command_text = " ".join(str(item) for item in command) if isinstance(command, (list, tuple)) else str(command or "")
    if any(word in command_text.lower().split() for word in (
        "reset", "clean", "push", "force", "rm", "rmdir", "del", "format", "shutdown", "reboot",
    )):
        return RiskLevel.CRITICAL
    if ToolEffect.SHELL in effects:
        return RiskLevel.HIGH
    if ToolEffect.NETWORK in effects or ToolEffect.BROWSER in effects:
        return RiskLevel.HIGH
    if ToolEffect.WRITE in effects:
        return RiskLevel.MEDIUM
    lowered = str(value).lower()
    if any(token in lowered for token in (
        "api_key", "api-key", "access_token", "refresh_token", "client_secret",
        "private_key", "password", "authorization",
    )):
        return RiskLevel.HIGH
    return RiskLevel.LOW


def assert_network_url_allowed(url: str, allowed_hosts: Sequence[str]) -> None:
    """Enforce the operator host allowlist for explicit outbound HTTP(S) URLs."""
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").rstrip(".").lower()
        port = parsed.port
    except ValueError as exc:
        raise PermissionError("Network URL is malformed") from exc
    if parsed.scheme not in {"http", "https"} or not host or parsed.username is not None or parsed.password is not None:
        raise PermissionError("Network actions require a credential-free HTTP(S) URL")
    if port not in {None, 80 if parsed.scheme == "http" else 443}:
        raise PermissionError("Network URL uses a non-standard port")
    normalized = tuple(item.strip().lower().rstrip(".") for item in allowed_hosts if item.strip())
    if not normalized or not any(host == allowed or host.endswith("." + allowed) for allowed in normalized):
        raise PermissionError(f"Network host is not allowlisted: {host}")


def assert_tool_allowed(policy: ExecutionPolicy, name: str, effects: Sequence[ToolEffect]) -> ToolPermission:
    if not policy.allow_tools:
        raise PermissionError("Tool execution is disabled by policy.")
    override = policy.permissions.get(name, ToolPermission())
    if override.allow is False:
        raise PermissionError(f"Tool execution is disabled by policy: {name}")
    blocked = {
        ToolEffect.DESTRUCTIVE: not policy.allow_destructive,
        ToolEffect.SHELL: not policy.allow_shell,
        ToolEffect.WRITE: not policy.allow_file_write,
        ToolEffect.NETWORK: not policy.allow_network,
        ToolEffect.BROWSER: not policy.allow_browser,
    }
    if any(blocked.get(effect, False) for effect in effects):
        raise PermissionError(f"Tool execution is disabled by policy: {name}")
    return override
