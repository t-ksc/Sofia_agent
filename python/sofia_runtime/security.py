"""Python parity layer for Sofia's centralized tool-effect and execution policy.

Unknown tools are privileged by default. Declared effects may add restrictions but
cannot downgrade reserved Sofia namespaces.
"""
from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from enum import StrEnum
from pathlib import Path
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

_SECRET_NAME = re.compile(
    r"^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|crt)|id_(?:rsa|ed25519)|"
    r"credentials(?:\.json)?|secrets?(?:\.json|\.ya?ml)?)$",
    re.IGNORECASE,
)
_HTTP_URL = re.compile(r"https?://[^\s\"'<>]+", re.IGNORECASE)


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
    allow_browser: bool = True
    allow_destructive: bool = False
    max_risk: RiskLevel = RiskLevel.HIGH
    max_steps: int = 12
    max_tool_calls_per_step: int = 4
    blocked_paths: tuple[str, ...] = (".env", ".git", "node_modules", ".sofia/secrets")
    allowed_hosts: tuple[str, ...] = ()
    permissions: Mapping[str, ToolPermission] = field(default_factory=dict)


def classify_tool_effects(name: str) -> tuple[ToolEffect, ...]:
    if name in {"browser.goto", "browser.navigate"}:
        return (ToolEffect.NETWORK, ToolEffect.READ)
    if name in {"browser.open", "browser.observe", "browser.screenshot", "browser.close"}:
        return (ToolEffect.READ,)
    if name.startswith("browser."):
        return (ToolEffect.BROWSER, ToolEffect.NETWORK)
    if name in {"desktop.system.discover", "desktop.workspace.list_files",
                "desktop.workspace.read_file", "desktop.screen.capture",
                "workspace.read_file", "workspace.list_files", "workspace.search",
                "git.diff"}:
        return (ToolEffect.READ,)
    if name == "project.verify":
        return (ToolEffect.SHELL,)
    if name in {"desktop.workspace.write_file", "workspace.write_file", "workspace.apply_patch"}:
        return (ToolEffect.WRITE,)
    if name == "terminal.run":
        # The Linux Bubblewrap runner always isolates networking.
        return (ToolEffect.SHELL,)
    if name == "desktop.process.run":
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


def is_secret_filename(name: str) -> bool:
    return bool(name) and _SECRET_NAME.fullmatch(name) is not None


def is_blocked_workspace_path(relative: str, blocked_paths: Sequence[str] = ()) -> bool:
    """Return True when a workspace-relative path matches policy or secret filenames."""
    if not relative or relative in {".", ""}:
        return False
    normalized = relative.replace("\\", "/").strip("/")
    if not normalized:
        return False
    parts = tuple(part for part in Path(normalized).parts if part not in {"", "."})
    lowered = tuple(part.lower() for part in parts)
    if any(is_secret_filename(part) for part in parts):
        return True
    policy_path = "/".join(lowered)
    segments = list(lowered)
    for pattern in blocked_paths:
        normalized_pattern = pattern.replace("\\", "/").strip("/").lower()
        if not normalized_pattern:
            continue
        pattern_parts = tuple(part for part in normalized_pattern.split("/") if part)
        if not pattern_parts:
            continue
        if policy_path == normalized_pattern or policy_path.startswith(normalized_pattern + "/"):
            return True
        if len(pattern_parts) == 1 and pattern_parts[0] in segments:
            return True
        width = len(pattern_parts)
        if any(tuple(segments[index:index + width]) == pattern_parts
               for index in range(max(0, len(segments) - width + 1))):
            return True
    return False


def collect_http_urls(value: object, output: list[str] | None = None) -> list[str]:
    found = output if output is not None else []
    if isinstance(value, str):
        for match in _HTTP_URL.finditer(value):
            url = match.group(0).rstrip("),.;")
            if url:
                found.append(url)
    elif isinstance(value, Mapping):
        for item in value.values():
            collect_http_urls(item, found)
    elif isinstance(value, (list, tuple)):
        for item in value:
            collect_http_urls(item, found)
    return found


def host_is_allowed(host: str, allowed_hosts: Sequence[str]) -> bool:
    candidate = host.rstrip(".").lower()
    if not candidate or not allowed_hosts:
        return False
    for allowed in allowed_hosts:
        normalized = allowed.rstrip(".").lower()
        if not normalized:
            continue
        if candidate == normalized or candidate.endswith("." + normalized):
            return True
    return False


def assert_network_hosts_allowed(
    policy: ExecutionPolicy,
    tool: str,
    raw_input: Mapping[str, object],
    effects: Sequence[ToolEffect],
) -> None:
    """Fail closed unless every network destination is on SOFIA_ALLOWED_HOSTS."""
    if ToolEffect.NETWORK not in effects:
        return
    explicit = raw_input.get("url")
    urls = collect_http_urls(raw_input)
    if isinstance(explicit, str) and explicit and explicit not in urls:
        urls.insert(0, explicit)
    if not urls:
        raise PermissionError("Network actions must expose an explicit HTTP(S) URL for allowlist enforcement.")
    if not policy.allowed_hosts:
        raise PermissionError("Network host is not allowlisted.")
    for url in urls:
        try:
            parsed = urlsplit(url)
        except ValueError as exc:
            raise PermissionError("Invalid network URL.") from exc
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise PermissionError("Invalid network URL.")
        if not host_is_allowed(parsed.hostname, policy.allowed_hosts):
            raise PermissionError("Network host is not allowlisted.")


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
        allow_browser=boolean("SOFIA_ALLOW_BROWSER", True),
        allow_destructive=boolean("SOFIA_ALLOW_DESTRUCTIVE", False),
        max_risk=risk,
        max_steps=positive_int("SOFIA_MAX_STEPS", 12, 50),
        max_tool_calls_per_step=positive_int("SOFIA_MAX_TOOL_CALLS_PER_STEP", 4, 16),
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
    if production and policy.allow_network and not policy.allowed_hosts:
        raise ValueError("SOFIA_ALLOWED_HOSTS is required when network/browser access is enabled in production.")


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
