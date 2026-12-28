import asyncio
import os
import time

import pytest
from fastapi.testclient import TestClient
from pydantic import SecretStr
from sofia_runtime.app import create_app
from sofia_runtime.approvals import SQLiteApprovalStore
from sofia_runtime.config import Settings
from sofia_runtime.messaging import MessagingIdentity, load_messaging_policy
from sofia_runtime.security import (
    ExecutionPolicy,
    ToolEffect,
    assert_network_hosts_allowed,
    assert_tool_allowed,
    classify_tool_effects,
    is_blocked_workspace_path,
)
from sofia_runtime.tools import RegistryToolGateway, SofiaTool, ToolContext, ToolRegistry
from sofia_runtime.workspace import WorkspaceRuntime


def test_approval_cannot_be_reused_across_input_hash_or_run(tmp_path):
    store = SQLiteApprovalStore(str(tmp_path / "approvals.sqlite3"), ttl_seconds=2, poll_interval=0.01)

    async def scenario():
        pending = asyncio.create_task(store.request(
            principal_id="owner", tool="workspace.write_file",
            input_hash="a" * 64, input_preview={"path": "a.py"},
            effects=(ToolEffect.WRITE,), run_id="run-a",
        ))
        deadline = time.monotonic() + 1
        requests = []
        while time.monotonic() < deadline and not requests:
            requests = await store.list_pending("owner")
            await asyncio.sleep(0.01)
        request_id = requests[0]["id"]
        assert await store.decide(request_id, "owner", approve=True, input_hash="b" * 64) is False
        assert await store.decide(request_id, "owner", approve=True, run_id="run-b") is False
        assert await store.decide(request_id, "owner", approve=True, input_hash="a" * 64, run_id="run-a") is True
        assert await pending is True

        reused = asyncio.create_task(store.request(
            principal_id="owner", tool="workspace.write_file",
            input_hash="c" * 64, input_preview={"path": "c.py"},
            effects=(ToolEffect.WRITE,), run_id="run-a",
        ))
        await asyncio.sleep(0.05)
        assert await store.decide(request_id, "owner", approve=True) is False
        reused.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reused

    asyncio.run(scenario())


def test_approval_store_requires_run_id_and_sets_private_permissions(tmp_path):
    database = tmp_path / "approvals.sqlite3"
    store = SQLiteApprovalStore(str(database), ttl_seconds=0.05, poll_interval=0.01)
    assert asyncio.run(store.request(
        principal_id="owner", tool="workspace.write_file",
        input_hash="d" * 64, input_preview={},
        effects=(ToolEffect.WRITE,), run_id="",
    )) is False
    if os.name == "posix":
        assert (database.stat().st_mode & 0o777) == 0o600


def test_restart_expires_orphaned_pending_approvals(tmp_path):
    database = str(tmp_path / "approvals.sqlite3")
    store = SQLiteApprovalStore(database, ttl_seconds=30, poll_interval=0.01)

    async def create_pending():
        task = asyncio.create_task(store.request(
            principal_id="owner", tool="workspace.write_file",
            input_hash="e" * 64, input_preview={"path": "x"},
            effects=(ToolEffect.WRITE,), run_id="run-orphan",
        ))
        deadline = time.monotonic() + 1
        pending = []
        while time.monotonic() < deadline and not pending:
            pending = await store.list_pending("owner")
            await asyncio.sleep(0.01)
        assert pending
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        return pending[0]["id"]

    request_id = asyncio.run(create_pending())
    restarted = SQLiteApprovalStore(database, ttl_seconds=30, poll_interval=0.01)
    assert asyncio.run(restarted.list_pending("owner")) == []
    assert asyncio.run(restarted.decide(request_id, "owner", approve=True)) is False


def test_approval_database_symlink_is_rejected(tmp_path):
    if os.name != "posix":
        pytest.skip("POSIX symlink policy")
    target = tmp_path / "real.sqlite3"
    target.write_bytes(b"")
    link = tmp_path / "approvals.sqlite3"
    link.symlink_to(target)
    with pytest.raises(PermissionError, match="symbolic links"):
        SQLiteApprovalStore(str(link))


def test_run_token_cannot_self_approve_and_scopes_fail_closed(tmp_path):
    settings = Settings(
        state_dir=str(tmp_path / "state"),
        api_bearer_token=SecretStr("run-token"),
        api_approval_token=SecretStr("approve-token"),
        api_principal_id="owner",
        api_scopes="agent:read",
    )
    client = TestClient(create_app(settings, gateway=object(), brain=object()))
    assert client.post(
        "/v1/runs", headers={"Authorization": "Bearer run-token"}, json={"task": "x"},
    ).status_code == 403
    assert client.get(
        "/v1/jobs", headers={"Authorization": "Bearer run-token"},
    ).status_code == 200
    assert client.get(
        "/v1/tool-approvals", headers={"Authorization": "Bearer run-token"},
    ).status_code == 403
    assert client.post(
        "/v1/runs", headers={"Authorization": "Bearer approve-token"}, json={"task": "x"},
    ).status_code == 401
    with pytest.raises(ValueError, match="distinct"):
        create_app(Settings(
            state_dir=str(tmp_path / "same"),
            api_bearer_token=SecretStr("shared-token"),
            api_approval_token=SecretStr("shared-token"),
        ))


def test_readiness_does_not_expose_configuration_names(tmp_path):
    response = TestClient(create_app(Settings(state_dir=str(tmp_path)))).get("/ready")
    body = response.json()
    assert body["ready"] is False
    assert "missing" not in body
    serialized = str(body)
    assert "SOFIA_" not in serialized
    assert "token" not in serialized.lower()


def test_browser_goto_requires_allowlisted_host():
    policy = ExecutionPolicy(allow_network=True, allowed_hosts=("example.com",))
    assert_tool_allowed(policy, "browser.goto", classify_tool_effects("browser.goto"))
    assert_network_hosts_allowed(
        policy, "browser.goto", {"url": "https://docs.example.com/path"},
        classify_tool_effects("browser.goto"),
    )
    with pytest.raises(PermissionError, match="allowlisted"):
        assert_network_hosts_allowed(
            policy, "browser.goto", {"url": "https://evil.example.net"},
            classify_tool_effects("browser.goto"),
        )
    with pytest.raises(PermissionError, match="allowlisted"):
        assert_network_hosts_allowed(
            ExecutionPolicy(allow_network=True), "browser.navigate",
            {"url": "https://example.com"}, classify_tool_effects("browser.navigate"),
        )


def test_gateway_blocks_browser_goto_without_network_or_allowed_host():
    async def run(_input, _context):
        raise AssertionError("navigation must not execute")

    tool = SofiaTool(
        "browser.goto", "Navigate",
        {"type": "object", "properties": {"url": {"type": "string"}}, "required": ["url"],
         "additionalProperties": False},
        run,
    )
    denied = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(denied.execute(
        "browser.goto", {"url": "https://example.com"}, ToolContext(runtime=None, run_id="run-1"),
    ))
    assert result.ok is False
    assert result.error and result.error["category"] == "permission_error"

    host_blocked = RegistryToolGateway(
        registry=ToolRegistry([tool]),
        policy=ExecutionPolicy(allow_network=True, allowed_hosts=("example.com",)),
    )
    blocked = asyncio.run(host_blocked.execute(
        "browser.goto", {"url": "https://not-allowed.test"}, ToolContext(runtime=None, run_id="run-1"),
    ))
    assert blocked.ok is False
    assert blocked.error and blocked.error["category"] == "permission_error"


def test_gateway_blocks_project_verify_without_shell_and_requires_approval():
    async def run(_input, _context):
        return {"ok": True}

    tool = SofiaTool(
        "project.verify", "Verify",
        {"type": "object", "properties": {"kind": {"type": "string"}}, "required": ["kind"],
         "additionalProperties": False},
        run,
    )
    denied = RegistryToolGateway(registry=ToolRegistry([tool]), policy=ExecutionPolicy())
    result = asyncio.run(denied.execute(
        "project.verify", {"kind": "test"}, ToolContext(runtime=None, principal_id="owner", run_id="run-1"),
    ))
    assert result.ok is False

    class Deny:
        async def request(self, **_kwargs):
            return False

    gated = RegistryToolGateway(
        registry=ToolRegistry([tool]),
        policy=ExecutionPolicy(allow_shell=True),
        approval=Deny(),
    )
    rejected = asyncio.run(gated.execute(
        "project.verify", {"kind": "test"},
        ToolContext(runtime=None, principal_id="owner", run_id="run-1"),
    ))
    assert rejected.ok is False
    assert rejected.error and rejected.error["category"] == "permission_error"


def test_telegram_owner_only_rejects_groups_and_multiple_users():
    group = load_messaging_policy({
        "SOFIA_TELEGRAM_ENABLED": "true",
        "SOFIA_TELEGRAM_ALLOWED_USER_IDS": "123",
        "SOFIA_TELEGRAM_ALLOWED_CHAT_IDS": "-100",
    })
    assert not group.allows(MessagingIdentity("telegram", "123", "-100"))
    multi = load_messaging_policy({
        "SOFIA_TELEGRAM_ENABLED": "true",
        "SOFIA_TELEGRAM_ALLOWED_USER_IDS": "123,456",
        "SOFIA_TELEGRAM_ALLOWED_CHAT_IDS": "123,456",
    })
    assert not multi.allows(MessagingIdentity("telegram", "123", "123"))
    owner = load_messaging_policy({
        "SOFIA_TELEGRAM_ENABLED": "true",
        "SOFIA_TELEGRAM_ALLOWED_USER_IDS": "123",
        "SOFIA_TELEGRAM_ALLOWED_CHAT_IDS": "123",
    })
    assert owner.allows(MessagingIdentity("telegram", "123", "123"))
    disabled = load_messaging_policy({
        "SOFIA_TELEGRAM_ENABLED": "false",
        "SOFIA_TELEGRAM_ALLOWED_USER_IDS": "123",
        "SOFIA_TELEGRAM_ALLOWED_CHAT_IDS": "123",
    })
    assert not disabled.allows(MessagingIdentity("telegram", "123", "123"))


def test_blocked_paths_cover_secret_globs_case_and_symlinks(tmp_path):
    runtime = WorkspaceRuntime(tmp_path, ExecutionPolicy())
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "main.py").write_text("print(1)", encoding="utf-8")
    (tmp_path / ".env.local").write_text("SECRET=1", encoding="utf-8")
    (tmp_path / "Cert.PEM").write_text("pem", encoding="utf-8")
    (tmp_path / "id.KEY").write_text("key", encoding="utf-8")
    (tmp_path / ".ENV").write_text("SECRET=2", encoding="utf-8")

    for path in (".env.local", "Cert.PEM", "id.KEY", ".ENV", "../outside.txt", ".git/config"):
        with pytest.raises(PermissionError):
            runtime.resolve(path, allow_missing=True)

    if os.name == "posix":
        (tmp_path / "notes.txt").symlink_to(tmp_path / ".env.local")
        with pytest.raises(PermissionError):
            runtime.resolve("notes.txt")
        outside = tmp_path.parent / "outside-secret.txt"
        outside.write_text("nope", encoding="utf-8")
        (tmp_path / "escape.txt").symlink_to(outside)
        with pytest.raises(PermissionError):
            runtime.resolve("escape.txt")

    listed = asyncio.run(runtime.list_files("."))
    names = {item["name"] for item in listed}
    assert "src" in names
    assert ".env.local" not in names
    assert "Cert.PEM" not in names
    assert is_blocked_workspace_path("nested/.env.production", (".env",))


def test_workspace_search_skips_secret_files(tmp_path):
    runtime = WorkspaceRuntime(tmp_path, ExecutionPolicy())
    (tmp_path / "readme.md").write_text("visible token", encoding="utf-8")
    (tmp_path / "private.pem").write_text("visible token", encoding="utf-8")
    matches = asyncio.run(runtime.search("visible"))
    assert [item["path"] for item in matches] == ["readme.md"]
