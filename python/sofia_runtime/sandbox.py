"""Linux process runner using Bubblewrap namespaces and util-linux rlimits.

This is opt-in and fail-closed. It is not a substitute for a dedicated VM for
untrusted multi-tenant workloads. Network access is always disabled.
"""
from __future__ import annotations

import asyncio
import os
import shutil
import signal
from pathlib import Path
from typing import Any

from .security import is_blocked_workspace_path, is_secret_filename


class SandboxUnavailableError(RuntimeError):
    pass


class SandboxOutputLimitError(RuntimeError):
    pass


class BubblewrapProcessRunner:
    def __init__(
        self,
        *,
        bwrap_path: str | None = None,
        prlimit_path: str | None = None,
        max_output_bytes: int = 1_000_000,
        max_memory_bytes: int = 1_073_741_824,
        max_processes: int = 64,
        max_file_bytes: int = 67_108_864,
        max_cpu_seconds: int = 30,
        blocked_paths: tuple[str, ...] = (".env", ".git", "node_modules", ".sofia/secrets"),
    ) -> None:
        self.bwrap_path = bwrap_path or shutil.which("bwrap") or ""
        self.prlimit_path = prlimit_path or shutil.which("prlimit") or ""
        if not self.bwrap_path or not Path(self.bwrap_path).is_file() or not os.access(self.bwrap_path, os.X_OK):
            raise SandboxUnavailableError("Executable Bubblewrap (bwrap) is required; process execution remains disabled")
        if not self.prlimit_path or not Path(self.prlimit_path).is_file() or not os.access(self.prlimit_path, os.X_OK):
            raise SandboxUnavailableError("Executable util-linux prlimit is required; process execution remains disabled")
        if os.name != "posix" or not Path("/proc").is_dir():
            raise SandboxUnavailableError("Linux process namespaces are required")
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            raise SandboxUnavailableError("The Sofia service must run as a non-root user for process limits to apply")
        if min(max_output_bytes, max_memory_bytes, max_processes, max_file_bytes, max_cpu_seconds) <= 0:
            raise ValueError("Sandbox resource limits must be positive")
        self.max_output_bytes = max_output_bytes
        self.max_memory_bytes = max_memory_bytes
        self.max_processes = max_processes
        self.max_file_bytes = max_file_bytes
        self.max_cpu_seconds = max_cpu_seconds
        self.blocked_paths = blocked_paths

    def build_command(self, argv: list[str], cwd: str, *, network_allowed: bool = False) -> list[str]:
        if network_allowed:
            raise PermissionError("Shell sandbox never grants network access; use the controlled egress gateway")
        root = Path(cwd).resolve(strict=True)
        if not root.is_dir():
            raise NotADirectoryError(str(root))
        if not argv or any(not isinstance(part, str) or "\x00" in part for part in argv):
            raise ValueError("Command must be a non-empty argument array without NUL bytes")

        sandbox = [
            self.bwrap_path,
            "--die-with-parent",
            "--new-session",
            "--unshare-all",
            "--dir", "/usr",
            "--ro-bind", "/usr", "/usr",
            "--symlink", "usr/bin", "/bin",
            "--symlink", "usr/sbin", "/sbin",
            "--dir", "/etc",
            "--tmpfs", "/etc",
            "--dir", "/tmp",
            "--tmpfs", "/tmp",
            "--dir", "/workspace",
            "--bind", str(root), "/workspace",
            "--dir", "/proc",
            "--proc", "/proc",
            "--dir", "/dev",
            "--dev", "/dev",
        ]
        # Mask policy-blocked paths inside the writable project mount.
        for relative in self.blocked_paths:
            blocked = Path(relative)
            if blocked.is_absolute() or not blocked.parts or blocked.as_posix() in {"", "."} or ".." in blocked.parts:
                raise ValueError(f"Invalid blocked path in sandbox policy: {relative}")
            host_target = root
            for part in blocked.parts:
                host_target = host_target / part
                if host_target.is_symlink():
                    raise PermissionError(f"Sandbox refuses blocked-path symlinks: {relative}")
            if not host_target.exists():
                continue
            destination = "/workspace/" + blocked.as_posix()
            if relative == "node_modules" and host_target.is_dir():
                # Keep preinstalled dependencies readable for builds, never writable.
                sandbox.extend(["--ro-bind", str(host_target), destination])
            elif host_target.is_dir():
                sandbox.extend(["--tmpfs", destination])
            else:
                sandbox.extend(["--ro-bind", "/dev/null", destination])
        masked = {Path(item).as_posix() for item in self.blocked_paths}
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            current = Path(dirpath)
            relative_dir = current.relative_to(root).as_posix()
            if relative_dir != "." and is_blocked_workspace_path(relative_dir, self.blocked_paths):
                dirnames[:] = []
                continue
            kept_dirs = []
            for name in dirnames:
                child = current / name
                relative = child.relative_to(root).as_posix()
                if child.is_symlink():
                    if is_blocked_workspace_path(relative, self.blocked_paths) or is_secret_filename(name):
                        raise PermissionError(f"Sandbox refuses blocked-path symlinks: {relative}")
                    continue
                if is_blocked_workspace_path(relative, self.blocked_paths):
                    if relative not in masked:
                        sandbox.extend(["--tmpfs", "/workspace/" + relative])
                        masked.add(relative)
                    continue
                kept_dirs.append(name)
            dirnames[:] = kept_dirs
            for name in filenames:
                child = current / name
                relative = child.relative_to(root).as_posix()
                if not (is_secret_filename(name) or is_blocked_workspace_path(relative, self.blocked_paths)):
                    continue
                if child.is_symlink():
                    raise PermissionError(f"Sandbox refuses blocked-path symlinks: {relative}")
                if relative in masked:
                    continue
                sandbox.extend(["--ro-bind", "/dev/null", "/workspace/" + relative])
                masked.add(relative)
        # Bind the host's shared libraries read-only when present.
        for target in ("/lib", "/lib64"):
            if Path(target).exists():
                sandbox.extend(["--dir", target, "--ro-bind", target, target])
        # Hide common host locations that can contain credentials or service state.
        for target in ("/root", "/home", "/run", "/var", "/opt", "/mnt", "/media", "/srv"):
            sandbox.extend(["--dir", target, "--tmpfs", target])
        sandbox.extend([
            "--chdir", "/workspace",
            "--clearenv",
            "--setenv", "PATH", "/usr/local/bin:/usr/bin",
            "--setenv", "HOME", "/tmp",
            "--setenv", "LANG", "C.UTF-8",
            "--",
            *argv,
        ])
        return [
            self.prlimit_path,
            f"--cpu={self.max_cpu_seconds}",
            f"--as={self.max_memory_bytes}",
            f"--nproc={self.max_processes}",
            f"--fsize={self.max_file_bytes}",
            "--core=0",
            "--nofile=64",
            "--",
            *sandbox,
        ]

    async def _read_limited(self, stream: asyncio.StreamReader) -> bytes:
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = await stream.read(64 * 1024)
            if not chunk:
                return b"".join(chunks)
            total += len(chunk)
            if total > self.max_output_bytes:
                raise SandboxOutputLimitError("Sandbox output exceeded configured limit")
            chunks.append(chunk)

    async def run(
        self,
        *,
        argv: list[str],
        cwd: str,
        timeout_seconds: float,
        network_allowed: bool,
    ) -> dict[str, Any]:
        command = self.build_command(argv, cwd, network_allowed=network_allowed)
        process = await asyncio.create_subprocess_exec(
            *command,
            cwd="/",
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
            env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
        )
        stdout_task = asyncio.create_task(self._read_limited(process.stdout))
        stderr_task = asyncio.create_task(self._read_limited(process.stderr))
        wait_task = asyncio.create_task(process.wait())
        try:
            stdout, stderr, return_code = await asyncio.wait_for(
                asyncio.gather(stdout_task, stderr_task, wait_task),
                timeout=max(1.0, float(timeout_seconds)),
            )
        except (TimeoutError, SandboxOutputLimitError, asyncio.CancelledError):
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await asyncio.gather(process.wait(), return_exceptions=True)
            for task in (stdout_task, stderr_task, wait_task):
                if not task.done():
                    task.cancel()
            await asyncio.gather(stdout_task, stderr_task, wait_task, return_exceptions=True)
            raise
        return {
            "argv": argv,
            "return_code": return_code,
            "stdout": stdout.decode("utf-8", errors="replace"),
            "stderr": stderr.decode("utf-8", errors="replace"),
            "sandbox": "bubblewrap",
            "network": "disabled",
        }
