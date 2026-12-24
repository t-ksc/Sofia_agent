"""Apply validated patch proposals only inside a disposable repository copy.

The original source tree is read-only from this module's perspective. The returned
workspace path is temporary and must be passed to the existing sandbox validator.
"""
from __future__ import annotations

import asyncio
import difflib
import hashlib
import inspect
import json
import os
import shutil
import tempfile
from collections.abc import Awaitable, Callable, Mapping
from pathlib import Path
from typing import Any

from .development_patches import PatchProposalValidator


class IsolatedPatchApplyError(RuntimeError):
    """Raised when an isolated patch cannot be applied safely."""


class IsolatedPatchApplier:
    """Create a disposable copy, apply hash-guarded edits, and return a review diff."""

    _SKIP_DIRS = frozenset({
        ".git", ".env", ".venv", "venv", "node_modules", "__pycache__",
        ".pytest_cache", ".mypy_cache", ".ruff_cache", "dist", "build",
        ".next", ".turbo", ".ssh", ".aws", ".kube", ".docker",
    })

    _SKIP_FILES = frozenset({
        ".npmrc", ".pypirc", ".netrc", "credentials", "credentials.json",
        "id_rsa", "id_ed25519",
    })
    _SKIP_SUFFIXES = (".pem", ".key", ".p12", ".pfx")

    @classmethod
    def _skip_directory(cls, name: str) -> bool:
        lowered = name.lower()
        return (
            lowered in cls._SKIP_DIRS
            or lowered.startswith((".env", "credentials", "secret"))
        )

    @classmethod
    def _skip_file(cls, name: str) -> bool:
        lowered = name.lower()
        return (
            lowered in cls._SKIP_FILES
            or lowered.startswith((".env", "secret", "credentials"))
            or lowered.endswith(cls._SKIP_SUFFIXES)
        )

    def __init__(
        self,
        validator: PatchProposalValidator | None = None,
        *,
        max_source_files: int = 20_000,
        max_source_bytes: int = 100_000_000,
        max_diff_bytes: int = 2_000_000,
    ) -> None:
        if min(max_source_files, max_source_bytes, max_diff_bytes) <= 0:
            raise ValueError("Applier limits must be positive")
        self.validator = validator or PatchProposalValidator()
        self.max_source_files = max_source_files
        self.max_source_bytes = max_source_bytes
        self.max_diff_bytes = max_diff_bytes

    def _copy_source(self, source: Path, destination: Path) -> tuple[int, int]:
        count = 0
        total = 0
        for root, dirs, files in os.walk(source, topdown=True, followlinks=False):
            root_path = Path(root)
            kept_dirs: list[str] = []
            for name in dirs:
                candidate = root_path / name
                if self._skip_directory(name) or candidate.is_symlink():
                    continue
                kept_dirs.append(name)
            dirs[:] = kept_dirs

            relative_root = root_path.relative_to(source)
            target_root = destination / relative_root
            target_root.mkdir(parents=True, exist_ok=True)
            for name in files:
                original = root_path / name
                if original.is_symlink() or self._skip_file(name):
                    continue
                if not original.is_file():
                    continue
                size = original.stat().st_size
                count += 1
                total += size
                if count > self.max_source_files or total > self.max_source_bytes:
                    raise IsolatedPatchApplyError("Source snapshot exceeds configured limits")
                target = target_root / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(original, target, follow_symlinks=False)
        return count, total

    @staticmethod
    def _safe_target(root: Path, relative: str) -> Path:
        parts = relative.split("/")
        current = root
        for part in parts[:-1]:
            current = current / part
            if current.is_symlink():
                raise IsolatedPatchApplyError("Patch path traverses a symlink")
        target = current / parts[-1]
        if target.is_symlink():
            raise IsolatedPatchApplyError("Patch target is a symlink")
        try:
            target.resolve(strict=False).relative_to(root.resolve(strict=True))
        except (OSError, ValueError) as exc:
            raise IsolatedPatchApplyError("Patch target escapes isolated workspace") from exc
        return target

    def apply(
        self,
        source_root: str | Path,
        artifact: dict[str, Any],
        *,
        workspace_parent: str | Path | None = None,
    ) -> dict[str, Any]:
        source = Path(source_root).resolve(strict=True)
        if not source.is_dir():
            raise IsolatedPatchApplyError("Source root must be a directory")
        validated = self.validator.validate(artifact)

        parent = Path(workspace_parent).resolve(strict=True) if workspace_parent else None
        if parent is not None and not parent.is_dir():
            raise IsolatedPatchApplyError("Workspace parent must be a directory")
        if parent is not None:
            try:
                parent.relative_to(source)
            except ValueError:
                pass
            else:
                raise IsolatedPatchApplyError("Workspace parent cannot be inside source root")
        workspace = Path(tempfile.mkdtemp(
            prefix="sofia-patch-", dir=str(parent) if parent else None,
        ))
        try:
            snapshot_files, snapshot_bytes = self._copy_source(source, workspace)
            diff_parts: list[str] = []
            for edit in validated["edits"]:
                target = self._safe_target(workspace, edit["path"])
                operation = edit["operation"]
                exists = target.exists()
                if operation == "create":
                    if exists:
                        raise IsolatedPatchApplyError(
                            f"Create target already exists: {edit['path']}"
                        )
                    old_text = ""
                else:
                    if not exists or not target.is_file():
                        raise IsolatedPatchApplyError(
                            f"Expected existing regular file: {edit['path']}"
                        )
                    old_bytes = target.read_bytes()
                    if hashlib.sha256(old_bytes).hexdigest() != edit["expected_sha256"]:
                        raise IsolatedPatchApplyError(f"Stale file hash: {edit['path']}")
                    try:
                        old_text = old_bytes.decode("utf-8")
                    except UnicodeDecodeError as exc:
                        raise IsolatedPatchApplyError(
                            "Binary source files cannot be patched"
                        ) from exc

                if operation == "delete":
                    target.unlink()
                    new_text = ""
                else:
                    new_text = edit["content"]
                    target.parent.mkdir(parents=True, exist_ok=True)
                    # Exclusive create prevents an unexpected target appearing.
                    if operation == "create":
                        with target.open("x", encoding="utf-8", newline="") as stream:
                            stream.write(new_text)
                    else:
                        with target.open("w", encoding="utf-8", newline="") as stream:
                            stream.write(new_text)

                diff_parts.extend(difflib.unified_diff(
                    old_text.splitlines(keepends=True),
                    new_text.splitlines(keepends=True),
                    fromfile=f"a/{edit['path']}" if operation != "create" else "/dev/null",
                    tofile=f"b/{edit['path']}" if operation != "delete" else "/dev/null",
                ))

            diff = "".join(diff_parts)
            if len(diff.encode("utf-8")) > self.max_diff_bytes:
                raise IsolatedPatchApplyError("Generated diff exceeds configured limit")
            return {
                "workspace": str(workspace),
                "snapshot_files": snapshot_files,
                "snapshot_bytes": snapshot_bytes,
                "diff": diff,
                "diff_sha256": hashlib.sha256(diff.encode("utf-8")).hexdigest(),
                "validated": True,
                "applied": True,
                "source_modified": False,
                "cleanup_required": True,
            }
        except BaseException:
            shutil.rmtree(workspace, ignore_errors=True)
            raise

    @staticmethod
    def cleanup(result: dict[str, Any]) -> None:
        """Remove a workspace returned by apply()."""
        workspace = result.get("workspace")
        if not isinstance(workspace, str) or not workspace:
            raise IsolatedPatchApplyError("Result does not contain a workspace path")
        path = Path(workspace)
        if not path.name.startswith("sofia-patch-"):
            raise IsolatedPatchApplyError("Refusing to clean an unrecognized workspace")
        shutil.rmtree(path, ignore_errors=False)


    async def apply_from_ledger(
        self,
        source_root: str | Path,
        artifact: dict[str, Any],
        *,
        task_store: Any,
        validation_executor: Any,
        owner_id: str,
        task_id: str,
        approved_by: str,
        workspace_parent: str | Path | None = None,
        timeout_seconds: float = 240,
    ) -> dict[str, Any]:
        """Use the durable task ledger and Bubblewrap executor as trusted integrations."""
        if timeout_seconds <= 0:
            raise ValueError("timeout_seconds must be positive")

        normalized = self.validator.validate(artifact)
        artifact_digest = hashlib.sha256(json.dumps(
            normalized, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        ).encode("utf-8")).hexdigest()

        async def verify(owner: str, task: str, approver: str) -> bool:
            return await task_store.verify_patch_approval(
                task,
                owner_id=owner,
                approved_by=approver,
                artifact_sha256=artifact_digest,
            )

        async def validate(workspace: Path) -> Mapping[str, Any]:
            return await validation_executor.validate_workspace(
                workspace, task_id=task_id, timeout_seconds=timeout_seconds,
            )

        return await self.apply_approved(
            source_root,
            artifact,
            owner_id=owner_id,
            task_id=task_id,
            approved_by=approved_by,
            approval_verifier=verify,
            validation_runner=validate,
            workspace_parent=workspace_parent,
        )

    async def apply_approved(
        self,
        source_root: str | Path,
        artifact: dict[str, Any],
        *,
        owner_id: str,
        task_id: str,
        approved_by: str,
        approval_verifier: Callable[[str, str, str], bool | Awaitable[bool]],
        validation_runner: Callable[[Path], Mapping[str, Any] | Awaitable[Mapping[str, Any]]],
        workspace_parent: str | Path | None = None,
    ) -> dict[str, Any]:
        """Verify durable owner approval, patch a throwaway copy, validate, then clean it.

        The verifier must consult the authoritative owner-scoped approval ledger. The
        validation callback must run the configured sandbox against the supplied
        temporary workspace. The callback and verifier are trusted integration points.
        """
        if not owner_id or not task_id or not approved_by:
            raise IsolatedPatchApplyError("Owner, task, and approver are required")
        approval = approval_verifier(owner_id, task_id, approved_by)
        if inspect.isawaitable(approval):
            approval = await approval
        if approval is not True:
            raise IsolatedPatchApplyError("Owner approval could not be verified")

        result = self.apply(
            source_root, artifact, workspace_parent=workspace_parent,
        )
        workspace = Path(result["workspace"])
        try:
            if inspect.iscoroutinefunction(validation_runner):
                validation = await asyncio.wait_for(
                    validation_runner(workspace), timeout=300,
                )
            else:
                # Do not abandon a background thread while it still has access to
                # the temporary workspace; synchronous callbacks finish before cleanup.
                validation = validation_runner(workspace)
                if inspect.isawaitable(validation):
                    validation = await asyncio.wait_for(validation, timeout=300)
            if not isinstance(validation, Mapping):
                raise IsolatedPatchApplyError("Validation runner must return a mapping")
            validation_data = dict(validation)
            passed = validation_data.get("passed") is True
            return {
                "task_id": task_id,
                "owner_id": owner_id,
                "approved_by": approved_by,
                "approval_verified": True,
                "validated": True,
                "applied_in_isolated_copy": True,
                "source_modified": False,
                "diff": result["diff"],
                "diff_sha256": result["diff_sha256"],
                "snapshot_files": result["snapshot_files"],
                "snapshot_bytes": result["snapshot_bytes"],
                "validation": validation_data,
                "passed": passed,
                "persisted": False,
            }
        finally:
            self.cleanup(result)
