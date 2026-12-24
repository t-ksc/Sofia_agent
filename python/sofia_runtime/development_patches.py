"""Policy validation for structured autonomous-development patch proposals.

This module validates patch artifacts only. It never writes files, invokes Git, or
executes commands. Applying a proposal requires a separate reviewed isolated applier.
"""
from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping, Sequence
from typing import Any


class PatchProposalError(ValueError):
    """Raised when a patch proposal violates the bounded patch policy."""


class PatchProposalValidator:
    """Validate create/update/delete file edits before any isolated application."""

    _OPERATIONS = frozenset({"create", "update", "delete"})
    _SENSITIVE_NAMES = frozenset({
        ".env", ".npmrc", ".pypirc", ".netrc", "credentials",
        "credentials.json", "id_rsa", "id_ed25519",
    })
    _SENSITIVE_PREFIXES = (".env", "secret", "credentials")
    _SENSITIVE_SUFFIXES = (".pem", ".key", ".p12", ".pfx")
    _PROTECTED_NAMES = frozenset({
        "pyproject.toml", "package.json", "package-lock.json",
        "pnpm-lock.yaml", "yarn.lock", "poetry.lock",
        "uv.lock", "cargo.lock", "dockerfile", "railway.json",
        "railway.toml",
    })
    _PROTECTED_PREFIXES = (
        ".github/workflows/", ".github/actions/",
        "src/api/auth/", "python/sofia_runtime/auth/",
    )
    _SHA256 = re.compile(r"^[0-9a-f]{64}$")

    def __init__(
        self, *, max_files: int = 20, max_file_bytes: int = 1_000_000,
        max_total_bytes: int = 5_000_000,
    ) -> None:
        if min(max_files, max_file_bytes, max_total_bytes) <= 0:
            raise ValueError("Patch limits must be positive")
        self.max_files = max_files
        self.max_file_bytes = max_file_bytes
        self.max_total_bytes = max_total_bytes

    @classmethod
    def _validate_path(cls, raw_path: Any) -> str:
        if not isinstance(raw_path, str) or not raw_path or "\x00" in raw_path:
            raise PatchProposalError("Patch path must be a non-empty string")
        if raw_path.startswith("/") or "\\" in raw_path:
            raise PatchProposalError("Absolute and platform-ambiguous paths are forbidden")
        parts = raw_path.split("/")
        if any(part in {"", ".", ".."} for part in parts):
            raise PatchProposalError("Patch path contains an unsafe path component")
        normalized = "/".join(parts)
        lower = normalized.lower()
        name = parts[-1].lower()
        directory_parts = [part.lower() for part in parts[:-1]]
        if any(
            part in {".git", ".ssh", ".aws", ".kube", ".docker", ".config"}
            or part.startswith(cls._SENSITIVE_PREFIXES)
            for part in directory_parts
        ):
            raise PatchProposalError(
                "Patch path targets a protected metadata or secret directory"
            )
        if (
            name in cls._SENSITIVE_NAMES
            or name.startswith(cls._SENSITIVE_PREFIXES)
            or name.endswith(tuple(cls._SENSITIVE_SUFFIXES))
        ):
            raise PatchProposalError("Patch path targets a sensitive file")
        if name in cls._PROTECTED_NAMES or lower.startswith(cls._PROTECTED_PREFIXES):
            raise PatchProposalError("Patch path targets protected project configuration")
        return normalized

    def digest(self, artifact: Mapping[str, Any]) -> str:
        """Return the stable digest used to bind exact normalized patch content to approval."""
        normalized = self.validate(artifact)
        encoded = json.dumps(
            normalized, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        ).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()

    def validate(self, artifact: Mapping[str, Any]) -> dict[str, Any]:
        if not isinstance(artifact, Mapping):
            raise PatchProposalError("Patch artifact must be an object")
        edits = artifact.get("edits")
        if not isinstance(edits, Sequence) or isinstance(edits, (str, bytes)) or not edits:
            raise PatchProposalError("Patch artifact must contain a non-empty edits array")
        if len(edits) > self.max_files:
            raise PatchProposalError("Patch exceeds the maximum file count")

        normalized: list[dict[str, Any]] = []
        seen: set[str] = set()
        total_bytes = 0
        for edit in edits:
            if not isinstance(edit, Mapping):
                raise PatchProposalError("Each patch edit must be an object")
            operation = edit.get("operation")
            if not isinstance(operation, str) or operation not in self._OPERATIONS:
                raise PatchProposalError("Unsupported patch operation")
            path = self._validate_path(edit.get("path"))
            if path in seen:
                raise PatchProposalError("A patch may edit each path only once")
            seen.add(path)

            expected = edit.get("expected_sha256")
            if operation == "create":
                if expected is not None:
                    raise PatchProposalError("Create edits must not include expected_sha256")
            elif not isinstance(expected, str) or not self._SHA256.fullmatch(expected):
                raise PatchProposalError(
                    "Update/delete edits require a lowercase SHA-256 precondition"
                )

            content = edit.get("content")
            if operation == "delete":
                if content is not None:
                    raise PatchProposalError("Delete edits must not include content")
                normalized.append({
                    "operation": operation, "path": path,
                    "expected_sha256": expected,
                })
                continue

            if not isinstance(content, str):
                raise PatchProposalError("Create/update edits require UTF-8 text content")
            if "\x00" in content:
                raise PatchProposalError("Binary/NUL-containing patch content is not supported")
            try:
                encoded = content.encode("utf-8")
            except UnicodeEncodeError as exc:
                raise PatchProposalError("Patch content must be valid UTF-8 text") from exc
            if len(encoded) > self.max_file_bytes:
                raise PatchProposalError("Patch file content exceeds the size limit")
            total_bytes += len(encoded)
            if total_bytes > self.max_total_bytes:
                raise PatchProposalError("Patch exceeds the total content size limit")
            normalized.append({
                "operation": operation, "path": path,
                "expected_sha256": expected, "content": content,
                "content_sha256": hashlib.sha256(encoded).hexdigest(),
            })

        return {
            "schema_version": 1,
            "edits": normalized,
            "file_count": len(normalized),
            "content_bytes": total_bytes,
            "validated": True,
            "applied": False,
        }
