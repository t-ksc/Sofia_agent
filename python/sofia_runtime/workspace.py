"""Workspace and process capabilities rooted to an explicitly configured directory."""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
from typing import Any, Sequence

from .security import ExecutionPolicy, ToolEffect
from .tools import SofiaTool, ToolContext


class WorkspaceRuntime:
    def __init__(self, root: str | Path, policy: ExecutionPolicy,
                 *, max_file_bytes: int = 2_000_000, max_process_seconds: float = 120,
                 process_runner: Any = None) -> None:
        self.root = Path(root).expanduser().resolve(strict=True)
        if not self.root.is_dir():
            raise NotADirectoryError(str(self.root))
        self.policy = policy
        self.max_file_bytes = max_file_bytes
        self.max_process_seconds = max_process_seconds
        # A real container/OS sandbox must be injected before commands can execute.
        self.process_runner = process_runner

    def resolve(self, relative: str, *, allow_missing: bool = False) -> Path:
        candidate = Path(relative)
        if candidate.is_absolute():
            raise PermissionError("Absolute paths are not allowed")
        resolved = (self.root / candidate).resolve(strict=not allow_missing)
        try:
            resolved.relative_to(self.root)
        except ValueError as exc:
            raise PermissionError("Path escapes the configured workspace") from exc
        rel = resolved.relative_to(self.root).as_posix()
        parts = Path(rel).parts
        for blocked in self.policy.blocked_paths:
            blocked_parts = Path(blocked).parts
            if any(parts[index:index + len(blocked_parts)] == blocked_parts
                   for index in range(max(1, len(parts) - len(blocked_parts) + 1))):
                raise PermissionError(f"Path is blocked by policy: {blocked}")
        return resolved

    async def read_bytes(self, path: str, *, max_bytes: int = 10 * 1024 * 1024) -> bytes:
        target = self.resolve(path)
        def read() -> bytes:
            size = target.stat().st_size
            if size > min(max_bytes, self.max_file_bytes):
                raise ValueError("File exceeds configured read limit")
            return target.read_bytes()
        return await asyncio.to_thread(read)

    async def read_file(self, path: str) -> dict[str, Any]:
        target = self.resolve(path)
        def read() -> dict[str, Any]:
            size = target.stat().st_size
            if size > self.max_file_bytes:
                raise ValueError("File exceeds configured read limit")
            return {"path": target.relative_to(self.root).as_posix(),
                    "content": target.read_text(encoding="utf-8"), "size_bytes": size}
        return await asyncio.to_thread(read)

    async def write_bytes(self, path: str, content: bytes) -> dict[str, Any]:
        target = self.resolve(path, allow_missing=True)
        if len(content) > self.max_file_bytes:
            raise ValueError("File exceeds configured write limit")
        def write() -> dict[str, Any]:
            target.parent.mkdir(parents=True, exist_ok=True)
            safe_target = self.resolve(path, allow_missing=True)
            import tempfile
            descriptor, temporary_name = tempfile.mkstemp(prefix=".sofia-", suffix=".tmp", dir=safe_target.parent)
            temporary = Path(temporary_name)
            try:
                with os.fdopen(descriptor, "wb") as handle:
                    handle.write(content)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, safe_target)
            finally:
                temporary.unlink(missing_ok=True)
            return {"path": safe_target.relative_to(self.root).as_posix(),
                    "size_bytes": safe_target.stat().st_size}
        return await asyncio.to_thread(write)

    async def write_file(self, path: str, content: str) -> dict[str, Any]:
        target = self.resolve(path, allow_missing=True)
        if len(content.encode("utf-8")) > self.max_file_bytes:
            raise ValueError("File exceeds configured write limit")
        def write() -> dict[str, Any]:
            target.parent.mkdir(parents=True, exist_ok=True)
            # Re-resolve after directory creation to reject a symlink introduced meanwhile.
            safe_target = self.resolve(path, allow_missing=True)
            import tempfile
            descriptor, temporary_name = tempfile.mkstemp(prefix=".sofia-", suffix=".tmp", dir=safe_target.parent)
            temporary = Path(temporary_name)
            try:
                with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                    handle.write(content)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temporary, safe_target)
            finally:
                temporary.unlink(missing_ok=True)
            return {"path": safe_target.relative_to(self.root).as_posix(),
                    "size_bytes": safe_target.stat().st_size}
        return await asyncio.to_thread(write)

    async def list_files(self, path: str = ".", *, limit: int = 500) -> list[dict[str, Any]]:
        target = self.resolve(path)
        bounded = max(1, min(limit, 1000))
        def scan() -> list[dict[str, Any]]:
            entries: list[dict[str, Any]] = []
            for item in sorted(target.iterdir(), key=lambda p: p.name.lower()):
                try:
                    safe = self.resolve(item.relative_to(self.root).as_posix())
                except (PermissionError, FileNotFoundError):
                    continue
                entries.append({"name": safe.name, "path": safe.relative_to(self.root).as_posix(),
                                "type": "directory" if safe.is_dir() else "file"})
                if len(entries) >= bounded:
                    break
            return entries
        return await asyncio.to_thread(scan)

    async def search(self, query: str, path: str = ".", *, limit: int = 100) -> list[dict[str, Any]]:
        if not query:
            raise ValueError("Search query must not be empty")
        target = self.resolve(path)
        bounded = max(1, min(limit, 500))
        def scan() -> list[dict[str, Any]]:
            matches: list[dict[str, Any]] = []
            for file in target.rglob("*"):
                if not file.is_file():
                    continue
                try:
                    safe = self.resolve(file.relative_to(self.root).as_posix())
                    if safe.stat().st_size > self.max_file_bytes:
                        continue
                    for line_number, line in enumerate(safe.read_text(encoding="utf-8", errors="replace").splitlines(), 1):
                        if query.casefold() in line.casefold():
                            matches.append({"path": safe.relative_to(self.root).as_posix(),
                                            "line": line_number, "text": line[:1000]})
                            if len(matches) >= bounded:
                                return matches
                except (PermissionError, OSError):
                    continue
            return matches
        return await asyncio.to_thread(scan)

    async def run_process(self, argv: Sequence[str], *, timeout_seconds: float = 30) -> dict[str, Any]:
        if not argv or any(not isinstance(part, str) for part in argv):
            raise ValueError("Command must be a non-empty argument array")
        if self.process_runner is None:
            raise PermissionError("No isolated process sandbox is configured for this runtime")
        timeout = max(1, min(float(timeout_seconds), self.max_process_seconds))
        return await self.process_runner.run(
            argv=list(argv), cwd=str(self.root), timeout_seconds=timeout,
            network_allowed=self.policy.allow_network,
        )


def create_workspace_tools(runtime: WorkspaceRuntime) -> list[SofiaTool]:
    async def read(args: dict[str, Any], _ctx: ToolContext) -> Any:
        return await runtime.read_file(args["path"])
    async def write(args: dict[str, Any], _ctx: ToolContext) -> Any:
        return await runtime.write_file(args["path"], args["content"])
    async def listing(args: dict[str, Any], _ctx: ToolContext) -> Any:
        return await runtime.list_files(args.get("path", "."), limit=args.get("limit", 500))
    async def search(args: dict[str, Any], _ctx: ToolContext) -> Any:
        return await runtime.search(args["query"], args.get("path", "."), limit=args.get("limit", 100))
    async def run(args: dict[str, Any], _ctx: ToolContext) -> Any:
        return await runtime.run_process(args["argv"], timeout_seconds=args.get("timeout_seconds", 30))
    return [
        SofiaTool("workspace.read_file", "Read a UTF-8 file inside the workspace.",
                  {"type":"object","properties":{"path":{"type":"string","minLength":1}},
                   "required":["path"],"additionalProperties":False}, read, (ToolEffect.READ,)),
        SofiaTool("workspace.write_file", "Write a UTF-8 file inside the workspace.",
                  {"type":"object","properties":{"path":{"type":"string","minLength":1},
                   "content":{"type":"string"}}, "required":["path","content"],"additionalProperties":False},
                  write, (ToolEffect.WRITE,)),
        SofiaTool("workspace.list_files", "List files and directories inside the workspace.",
                  {"type":"object","properties":{"path":{"type":"string"},"limit":{"type":"integer"}},
                   "additionalProperties":False}, listing, (ToolEffect.READ,)),
        SofiaTool("workspace.search", "Search text in files inside the workspace.",
                  {"type":"object","properties":{"query":{"type":"string","minLength":1},
                   "path":{"type":"string"},"limit":{"type":"integer"}},
                   "required":["query"],"additionalProperties":False}, search, (ToolEffect.READ,)),
        SofiaTool("terminal.run", "Run a process using an argument array without a shell.",
                  {"type":"object","properties":{"argv":{"type":"array","items":{"type":"string"}},
                   "timeout_seconds":{"type":"number"}}, "required":["argv"],"additionalProperties":False},
                  run, (ToolEffect.SHELL,)),
    ]
