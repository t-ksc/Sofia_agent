"""Bounded, read-only repository inventory for Sofia's development planner."""
from __future__ import annotations

import os
import re
from pathlib import Path
from typing import Any

_MARKER = re.compile(r"\b(TODO|FIXME|HACK)\b[: ]?(.*)", re.IGNORECASE)
_SECRET_VALUE = re.compile(
    r"(?i)\b(api[_-]?key|access[_-]?token|token|secret|password|passwd|authorization)"
    r"\b\s*[:=]\s*([^\s,;]+)"
)
_TEST_NAME = re.compile(
    r"(^test_.*\.py$|.*_test\.py$|.*\.test\.[^.]+$|.*\.spec\.[^.]+$)", re.IGNORECASE
)
_PROJECT_MANIFESTS = {
    "pyproject.toml", "package.json", "cargo.toml", "go.mod", "requirements.txt",
    "poetry.lock", "pnpm-lock.yaml", "package-lock.json", "yarn.lock",
}
_SKIP_DIRS = {
    ".git", ".hg", ".svn", ".venv", "venv", "__pycache__", "node_modules",
    "dist", "build", "target", ".next", ".turbo", ".pytest_cache", ".mypy_cache",
}
_SKIP_NAMES = {
    ".env", ".env.local", ".env.production", "id_rsa", "id_ed25519",
    "credentials.json", "secrets.json",
}
_TEXT_SUFFIXES = {
    ".py", ".pyi", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs",
    ".toml", ".yaml", ".yml", ".md", ".json", ".sql", ".sh",
}


def _is_sensitive_name(name: str) -> bool:
    lowered = name.lower()
    return (
        lowered.startswith(".env")
        or "secret" in lowered
        or "credential" in lowered
        or "private_key" in lowered
        or lowered.endswith((".pem", ".key", ".p12", ".pfx"))
    )


class RepositoryScanner:
    """Read-only, bounded scanner. It never follows symlinks or executes repository code."""

    def __init__(
        self,
        *,
        max_files: int = 2_000,
        max_file_bytes: int = 256_000,
        max_total_bytes: int = 8_000_000,
        max_findings: int = 100,
    ) -> None:
        if min(max_files, max_file_bytes, max_total_bytes, max_findings) <= 0:
            raise ValueError("scanner limits must be positive")
        self.max_files = max_files
        self.max_file_bytes = max_file_bytes
        self.max_total_bytes = max_total_bytes
        self.max_findings = max_findings

    def scan(self, root: str | Path) -> dict[str, Any]:
        base = Path(root).expanduser().resolve(strict=True)
        if not base.is_dir():
            raise ValueError("repository root must be a directory")

        counts: dict[str, int] = {}
        findings: list[dict[str, Any]] = []
        manifest_files: list[str] = []
        test_files = source_files = 0
        scanned_files = total_bytes = 0
        truncated = False

        for current, dirs, files in os.walk(base, topdown=True, followlinks=False):
            current_path = Path(current)
            dirs[:] = sorted(
                name for name in dirs
                if name not in _SKIP_DIRS
                and not _is_sensitive_name(name)
                and not (current_path / name).is_symlink()
            )
            for name in sorted(files):
                path = current_path / name
                if path.is_symlink() or name.lower() in _SKIP_NAMES or _is_sensitive_name(name):
                    continue
                if path.suffix.lower() not in _TEXT_SUFFIXES:
                    continue
                if scanned_files >= self.max_files or total_bytes >= self.max_total_bytes:
                    truncated = True
                    break
                try:
                    size = path.stat().st_size
                    if size > self.max_file_bytes or total_bytes + size > self.max_total_bytes:
                        truncated = True
                        continue
                    raw = path.read_bytes()
                except OSError:
                    continue

                scanned_files += 1
                total_bytes += len(raw)
                language = path.suffix.lower().lstrip(".")
                counts[language] = counts.get(language, 0) + 1
                relative = path.relative_to(base).as_posix()
                if name.lower() in _PROJECT_MANIFESTS:
                    manifest_files.append(relative)
                path_parts = {part.lower() for part in path.relative_to(base).parts[:-1]}
                if _TEST_NAME.match(name) or path_parts.intersection(
                    {"test", "tests", "__tests__", "spec", "specs"}
                ):
                    test_files += 1
                elif language in {"py", "pyi", "ts", "tsx", "js", "jsx", "rs", "go"}:
                    source_files += 1

                try:
                    source = raw.decode("utf-8")
                except UnicodeDecodeError:
                    continue
                for line_number, line in enumerate(source.splitlines(), start=1):
                    match = _MARKER.search(line)
                    if match is None:
                        continue
                    if len(findings) >= self.max_findings:
                        truncated = True
                        break
                    summary = _SECRET_VALUE.sub(r"\1=[REDACTED]", match.group(2).strip())
                    findings.append({
                        "kind": match.group(1).upper(),
                        "path": relative,
                        "line": line_number,
                        "summary": summary[:240],
                    })
            if truncated and (scanned_files >= self.max_files or total_bytes >= self.max_total_bytes):
                break

        return {
            "root_name": base.name,
            "scanned_files": scanned_files,
            "scanned_bytes": total_bytes,
            "language_counts": dict(sorted(counts.items())),
            "source_files": source_files,
            "test_files": test_files,
            "test_coverage_signal": "tests_present" if test_files else "no_test_files_detected",
            "project_manifests": sorted(manifest_files),
            "findings": findings,
            "truncated": truncated,
            "read_only": True,
            "executed_code": False,
        }
