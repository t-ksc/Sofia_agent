"""Isolated, offline validation adapter for autonomous development tasks.

This adapter intentionally runs only operator-configured validation commands. It does
not interpret task prose as shell, does not apply patches, and never mounts the source
repository or its Git metadata into the sandbox.
"""
from __future__ import annotations

import asyncio
import shutil
import tempfile
from pathlib import Path
from typing import Any, Mapping, Sequence

from .sandbox import BubblewrapProcessRunner


class DevelopmentWorkspaceError(RuntimeError):
    """Raised when a safe isolated validation workspace cannot be prepared."""


class SandboxedValidationExecutor:
    """Run a fixed validation command set against a bounded source snapshot.

    Commands are configuration, not task input. The command allowlist is deliberately
    small; each command is passed as argv (never through a shell) to Bubblewrap, with
    network disabled by the runner.
    """

    _ALLOWED_EXECUTABLES = frozenset({"python", "python3", "pytest", "ruff", "npm", "cargo"})
    _EXCLUDED_NAMES = frozenset({
        ".git", ".env", ".venv", "venv", "node_modules", "__pycache__",
        ".pytest_cache", ".mypy_cache", ".ruff_cache", ".sofia", ".ssh",
        ".aws", ".kube", ".docker", ".config",
    })
    _SENSITIVE_FILE_NAMES = frozenset({
        ".npmrc", ".pypirc", ".netrc", "id_rsa", "id_ed25519",
    })
    _SENSITIVE_SUFFIXES = frozenset({".pem", ".key", ".p12", ".pfx"})

    def __init__(
        self,
        *,
        source_root: str | Path,
        runner: BubblewrapProcessRunner,
        validation_commands: Sequence[Sequence[str]],
        max_files: int = 2_000,
        max_file_bytes: int = 2_000_000,
        max_total_bytes: int = 100_000_000,
        command_timeout_seconds: float = 120,
    ) -> None:
        self.source_root = Path(source_root).resolve(strict=True)
        if not self.source_root.is_dir():
            raise DevelopmentWorkspaceError("source_root must be a directory")
        if not validation_commands:
            raise ValueError("At least one operator-configured validation command is required")
        if min(max_files, max_file_bytes, max_total_bytes) <= 0 or command_timeout_seconds <= 0:
            raise ValueError("Workspace and timeout limits must be positive")
        normalized: list[tuple[str, ...]] = []
        for command in validation_commands:
            argv = tuple(command)
            if not argv or argv[0] not in self._ALLOWED_EXECUTABLES:
                raise ValueError("Validation command executable is not allowlisted")
            if any(not isinstance(part, str) or not part or "\x00" in part for part in argv):
                raise ValueError("Validation argv must contain non-empty strings without NUL bytes")
            if any(part in {"-c", "--command"} for part in argv):
                raise ValueError("Shell command-string execution is not permitted")
            normalized.append(argv)
        self.runner = runner
        self.validation_commands = tuple(normalized)
        self.max_files = max_files
        self.max_file_bytes = max_file_bytes
        self.max_total_bytes = max_total_bytes
        self.command_timeout_seconds = command_timeout_seconds

    @classmethod
    def _is_excluded_relative(cls, relative: Path) -> bool:
        for part in relative.parts:
            lowered = part.lower()
            if (
                lowered in cls._EXCLUDED_NAMES
                or lowered.startswith((".env", "credentials", "secret"))
            ):
                return True
            if (
                lowered in cls._SENSITIVE_FILE_NAMES
                or lowered.endswith(tuple(cls._SENSITIVE_SUFFIXES))
            ):
                return True
        return False

    def _copy_snapshot(self, destination: Path) -> tuple[int, int]:
        files = 0
        total_bytes = 0
        for path in self.source_root.rglob("*"):
            relative = path.relative_to(self.source_root)
            if self._is_excluded_relative(relative):
                continue
            if path.is_symlink():
                continue
            if path.is_dir():
                continue
            if not path.is_file():
                continue
            size = path.stat().st_size
            if size > self.max_file_bytes:
                raise DevelopmentWorkspaceError(f"Source file exceeds size limit: {relative}")
            files += 1
            total_bytes += size
            if files > self.max_files or total_bytes > self.max_total_bytes:
                raise DevelopmentWorkspaceError("Source snapshot exceeds configured bounds")
            target = destination / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(path, target)
        return files, total_bytes

    async def validate_workspace(
        self, workspace_root: str | Path, *, task_id: str, timeout_seconds: float
    ) -> Mapping[str, Any]:
        """Run the configured offline validation commands in an existing patched copy."""
        workspace = Path(workspace_root).resolve(strict=True)
        if not workspace.is_dir():
            raise DevelopmentWorkspaceError("Validation workspace must be a directory")
        try:
            workspace.relative_to(self.source_root)
        except ValueError:
            pass
        else:
            raise DevelopmentWorkspaceError(
                "Validation workspace must not be inside the source repository"
            )
        if timeout_seconds <= 0:
            raise ValueError("timeout_seconds must be positive")

        reports: list[dict[str, Any]] = []
        remaining = min(float(timeout_seconds), self.command_timeout_seconds)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + remaining
        for argv in self.validation_commands:
            command_timeout = deadline - loop.time()
            if command_timeout <= 0:
                raise TimeoutError("Development validation budget exhausted")
            report = await self.runner.run(
                argv=list(argv), cwd=str(workspace),
                timeout_seconds=command_timeout, network_allowed=False,
            )
            reports.append(report)
            if report.get("return_code") != 0:
                break
        return {
            "adapter": "bubblewrap-validation",
            "task_id": task_id,
            "workspace_snapshot": False,
            "network": "disabled",
            "source_repository_modified": False,
            "commands": reports,
            "passed": bool(reports)
                and all(item.get("return_code") == 0 for item in reports)
                and len(reports) == len(self.validation_commands),
        }

    async def execute(
        self, task: Mapping[str, Any], *, timeout_seconds: float
    ) -> Mapping[str, Any]:
        # Deliberately do not interpolate title/description/source into argv or paths.
        if timeout_seconds <= 0:
            raise ValueError("timeout_seconds must be positive")
        with tempfile.TemporaryDirectory(prefix="sofia-dev-validation-") as temporary:
            workspace = Path(temporary) / "workspace"
            workspace.mkdir()
            file_count, snapshot_bytes = await asyncio.to_thread(
                self._copy_snapshot, workspace,
            )
            reports: list[dict[str, Any]] = []
            remaining = min(float(timeout_seconds), self.command_timeout_seconds)
            loop = asyncio.get_running_loop()
            deadline = loop.time() + remaining
            for argv in self.validation_commands:
                command_timeout = deadline - loop.time()
                if command_timeout <= 0:
                    raise TimeoutError("Development validation budget exhausted")
                report = await self.runner.run(
                    argv=list(argv), cwd=str(workspace),
                    timeout_seconds=command_timeout, network_allowed=False,
                )
                reports.append(report)
                if report.get("return_code") != 0:
                    break
            return {
                "adapter": "bubblewrap-validation",
                "task_id": str(task.get("id", "")),
                "snapshot": {"files": file_count, "bytes": snapshot_bytes},
                "network": "disabled",
                "source_repository_modified": False,
                "commands": reports,
                "passed": bool(reports) and all(item.get("return_code") == 0 for item in reports)
                    and len(reports) == len(self.validation_commands),
            }
