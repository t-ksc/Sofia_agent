"""Explicit, policy-bound composition for local project tools.

No shell sandbox, approval channel, or audit backend is invented here. Hosts
must inject those capabilities; missing approvals keep side-effecting tools closed.
"""
from __future__ import annotations

from pathlib import Path
from typing import Any

from .security import ExecutionPolicy
from .tools import ApprovalHandler, AuditSink, RegistryToolGateway, ToolRegistry
from .workspace import WorkspaceRuntime, create_workspace_tools
from .browser import BrowserRuntime, create_browser_tools


def compose_project_gateway(
    root: str | Path,
    *,
    policy: ExecutionPolicy,
    approval: ApprovalHandler | None = None,
    audit: AuditSink | None = None,
    process_runner: Any = None,
    browser_runtime: BrowserRuntime | None = None,
) -> tuple[WorkspaceRuntime, RegistryToolGateway]:
    """Compose file and process adapters behind Sofia's single policy gateway.

    The root must already exist. Process execution remains unavailable unless a
    host injects an isolated process runner. Writes and other side effects remain
    unavailable unless the host injects an approval handler.
    """
    runtime = WorkspaceRuntime(root, policy, process_runner=process_runner)
    tools = create_workspace_tools(runtime)
    if browser_runtime is not None:
        tools.extend(create_browser_tools(browser_runtime))
    registry = ToolRegistry(tools)
    gateway = RegistryToolGateway(
        registry=registry,
        policy=policy,
        runtime=runtime,
        approval=approval,
        audit=audit,
    )
    return runtime, gateway
