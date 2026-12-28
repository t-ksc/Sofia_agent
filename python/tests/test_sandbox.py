from pathlib import Path

import pytest

from sofia_runtime.sandbox import BubblewrapProcessRunner, SandboxUnavailableError


@pytest.fixture(autouse=True)
def _sandbox_test_non_root(monkeypatch):
    monkeypatch.setattr("sofia_runtime.sandbox.os.geteuid", lambda: 1000)


def _runner(tmp_path: Path) -> BubblewrapProcessRunner:
    bwrap = tmp_path / "bwrap"
    prlimit = tmp_path / "prlimit"
    bwrap.write_text("placeholder", encoding="utf-8")
    prlimit.write_text("placeholder", encoding="utf-8")
    bwrap.chmod(0o755)
    prlimit.chmod(0o755)
    return BubblewrapProcessRunner(
        bwrap_path=str(bwrap),
        prlimit_path=str(prlimit),
    )


def test_sandbox_command_isolated_and_workspace_scoped(tmp_path):
    runner = _runner(tmp_path)
    command = runner.build_command(["python", "-V"], str(tmp_path))
    assert command[0].endswith("prlimit")
    assert "--unshare-all" in command
    assert "--tmpfs" in command
    assert "--bind" in command
    assert str(tmp_path.resolve()) in command
    assert "/workspace" in command
    assert "--clearenv" in command
    assert "--" in command
    assert command[-2:] == ["python", "-V"]
    assert "--network" not in command


def test_sandbox_never_grants_network_to_shell(tmp_path):
    runner = _runner(tmp_path)
    with pytest.raises(PermissionError, match="never grants network"):
        runner.build_command(["python", "-V"], str(tmp_path), network_allowed=True)


def test_sandbox_rejects_missing_bwrap(tmp_path):
    prlimit = tmp_path / "prlimit"
    prlimit.write_text("placeholder", encoding="utf-8")
    prlimit.chmod(0o755)
    with pytest.raises(SandboxUnavailableError, match="Bubblewrap"):
        BubblewrapProcessRunner(
            bwrap_path=str(tmp_path / "missing-bwrap"),
            prlimit_path=str(prlimit),
        )


def test_sandbox_rejects_empty_or_invalid_command(tmp_path):
    runner = _runner(tmp_path)
    with pytest.raises(ValueError):
        runner.build_command([], str(tmp_path))
    with pytest.raises(ValueError):
        runner.build_command(["python", "\x00"], str(tmp_path))



def test_sandbox_masks_existing_secret_files_and_metadata_dirs(tmp_path):
    (tmp_path / ".env").write_text("API_KEY=secret", encoding="utf-8")
    (tmp_path / ".git").mkdir()
    runner = _runner(tmp_path)
    command = runner.build_command(["python", "-V"], str(tmp_path))
    assert any(
        command[i:i + 3] == ["--ro-bind", "/dev/null", "/workspace/.env"]
        for i in range(len(command) - 2)
    )
    assert "--tmpfs" in command
    assert "/workspace/.git" in command


def test_sandbox_rejects_blocked_path_symlinks(tmp_path):
    outside = tmp_path.parent / "external-secret"
    outside.write_text("secret", encoding="utf-8")
    (tmp_path / ".env").symlink_to(outside)
    runner = _runner(tmp_path)
    with pytest.raises(PermissionError, match="symlinks"):
        runner.build_command(["python", "-V"], str(tmp_path))



def test_sandbox_rejects_symlinked_parent_of_blocked_path(tmp_path):
    outside = tmp_path.parent / "outside-secret-dir"
    outside.mkdir()
    (outside / "secrets").mkdir()
    (tmp_path / ".sofia").symlink_to(outside, target_is_directory=True)
    runner = _runner(tmp_path)
    with pytest.raises(PermissionError, match="symlinks"):
        runner.build_command(["python", "-V"], str(tmp_path))


def test_sandbox_rejects_root_service_identity(tmp_path, monkeypatch):
    monkeypatch.setattr("sofia_runtime.sandbox.os.geteuid", lambda: 0)
    bwrap = tmp_path / "bwrap"
    prlimit = tmp_path / "prlimit"
    bwrap.write_text("placeholder", encoding="utf-8")
    prlimit.write_text("placeholder", encoding="utf-8")
    bwrap.chmod(0o755)
    prlimit.chmod(0o755)
    with pytest.raises(SandboxUnavailableError, match="non-root"):
        BubblewrapProcessRunner(bwrap_path=str(bwrap), prlimit_path=str(prlimit))



def test_sandbox_keeps_preinstalled_node_modules_read_only(tmp_path):
    modules = tmp_path / "node_modules"
    modules.mkdir()
    runner = _runner(tmp_path)
    command = runner.build_command(["npm", "test"], str(tmp_path))
    assert any(
        command[i:i + 3] == ["--ro-bind", str(modules), "/workspace/node_modules"]
        for i in range(len(command) - 2)
    )
