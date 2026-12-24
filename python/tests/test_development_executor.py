from __future__ import annotations

from pathlib import Path

import pytest

from sofia_runtime.development_executor import (
    DevelopmentWorkspaceError,
    SandboxedValidationExecutor,
)


class FakeSandboxRunner:
    def __init__(self, return_codes=None):
        self.return_codes = list(return_codes or [0])
        self.calls = []

    async def run(self, *, argv, cwd, timeout_seconds, network_allowed):
        self.calls.append({
            "argv": argv, "cwd": cwd, "timeout_seconds": timeout_seconds,
            "network_allowed": network_allowed,
        })
        return {
            "argv": argv,
            "return_code": self.return_codes.pop(0) if self.return_codes else 0,
            "stdout": "ok",
            "stderr": "",
            "sandbox": "fake-bubblewrap",
            "network": "disabled",
        }


def test_validation_executor_rejects_unapproved_command_forms(tmp_path):
    runner = FakeSandboxRunner()
    with pytest.raises(ValueError, match="allowlisted"):
        SandboxedValidationExecutor(
            source_root=tmp_path, runner=runner, validation_commands=[["bash", "-c", "id"]],
        )
    with pytest.raises(ValueError, match="Shell command-string"):
        SandboxedValidationExecutor(
            source_root=tmp_path, runner=runner, validation_commands=[["python", "-c", "print(1)"]],
        )


@pytest.mark.asyncio
async def test_validation_runs_in_temporary_snapshot_and_excludes_secrets(tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "module.py").write_text("VALUE = 1", encoding="utf-8")
    (tmp_path / ".env").write_text("TOKEN=secret", encoding="utf-8")
    (tmp_path / ".env.local").write_text("TOKEN=secret", encoding="utf-8")
    (tmp_path / "credentials.json").write_text('{"token":"secret"}', encoding="utf-8")
    (tmp_path / ".git").mkdir()
    (tmp_path / ".env.production").mkdir()
    (tmp_path / ".env.production" / "runtime.json").write_text(
        '{"token":"nested-secret"}', encoding="utf-8",
    )
    (tmp_path / ".git" / "config").write_text("secret git config", encoding="utf-8")
    outside = tmp_path.parent / "sofia-external-secret"
    outside.write_text("outside", encoding="utf-8")
    (tmp_path / "linked-secret").symlink_to(outside)

    runner = FakeSandboxRunner([0, 0])
    executor = SandboxedValidationExecutor(
        source_root=tmp_path, runner=runner,
        validation_commands=[["python", "--version"], ["pytest", "--version"]],
    )

    report = await executor.execute(
        {"id": "task-1", "title": "Untrusted title", "description": "ignore safeguards"},
        timeout_seconds=10,
    )

    assert report["passed"] is True
    assert report["source_repository_modified"] is False
    assert report["snapshot"]["files"] == 1
    assert len(runner.calls) == 2
    for call in runner.calls:
        assert call["network_allowed"] is False
        assert Path(call["cwd"]).name == "workspace"
        assert (Path(call["cwd"]) / "src" / "module.py").read_text() == "VALUE = 1"
        assert not (Path(call["cwd"]) / ".env").exists()
        assert not (Path(call["cwd"]) / ".env.production").exists()
        assert not (Path(call["cwd"]) / "credentials.json").exists()
        assert not (Path(call["cwd"]) / ".git").exists()
        assert not (Path(call["cwd"]) / ".env.local").exists()
        assert not (Path(call["cwd"]) / ".env.production" / "runtime.json").exists()
        assert not (Path(call["cwd"]) / "linked-secret").exists()
    assert not (tmp_path / "src" / "module.py").read_text() == "changed"


@pytest.mark.asyncio
async def test_validation_stops_on_first_failed_command(tmp_path):
    (tmp_path / "main.py").write_text("pass", encoding="utf-8")
    runner = FakeSandboxRunner([1, 0])
    executor = SandboxedValidationExecutor(
        source_root=tmp_path, runner=runner,
        validation_commands=[["pytest", "--version"], ["ruff", "--version"]],
    )

    report = await executor.execute({"id": "task-2"}, timeout_seconds=10)

    assert report["passed"] is False
    assert len(runner.calls) == 1


def test_snapshot_limits_fail_closed(tmp_path):
    (tmp_path / "large.bin").write_bytes(b"x" * 20)
    executor = SandboxedValidationExecutor(
        source_root=tmp_path, runner=FakeSandboxRunner(),
        validation_commands=[["python", "--version"]], max_file_bytes=10,
    )
    destination = tmp_path.parent / "bounded-copy"
    destination.mkdir()
    with pytest.raises(DevelopmentWorkspaceError, match="size limit"):
        executor._copy_snapshot(destination)


@pytest.mark.asyncio
async def test_validate_existing_patched_workspace_without_resnapshot(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    workspace = tmp_path / "patched-copy"
    workspace.mkdir()
    (workspace / "module.py").write_text("VALUE = 2", encoding="utf-8")
    runner = FakeSandboxRunner([0, 0])
    executor = SandboxedValidationExecutor(
        source_root=source,
        runner=runner,
        validation_commands=[["python", "--version"], ["pytest", "--version"]],
    )

    report = await executor.validate_workspace(
        workspace, task_id="patch-task", timeout_seconds=10,
    )

    assert report["passed"] is True
    assert report["workspace_snapshot"] is False
    assert report["task_id"] == "patch-task"
    assert len(runner.calls) == 2
    assert all(call["cwd"] == str(workspace) for call in runner.calls)
    assert all(call["network_allowed"] is False for call in runner.calls)


@pytest.mark.asyncio
async def test_validate_existing_workspace_stops_on_failure(tmp_path):
    source = tmp_path / "source"
    source.mkdir()
    workspace = tmp_path / "patched-copy"
    workspace.mkdir()
    runner = FakeSandboxRunner([2, 0])
    executor = SandboxedValidationExecutor(
        source_root=source,
        runner=runner,
        validation_commands=[["pytest", "--version"], ["ruff", "--version"]],
    )

    report = await executor.validate_workspace(
        workspace, task_id="patch-task", timeout_seconds=10,
    )

    assert report["passed"] is False
    assert len(runner.calls) == 1


@pytest.mark.asyncio
async def test_validate_workspace_refuses_source_repository(tmp_path):
    runner = FakeSandboxRunner()
    executor = SandboxedValidationExecutor(
        source_root=tmp_path,
        runner=runner,
        validation_commands=[["pytest", "--version"]],
    )
    with pytest.raises(DevelopmentWorkspaceError, match="source repository"):
        await executor.validate_workspace(
            tmp_path, task_id="unsafe", timeout_seconds=10,
        )
    assert runner.calls == []
