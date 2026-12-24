"""Encrypted implementation of Sofia's existing user-memory store interface."""
from __future__ import annotations

import json
from pathlib import Path

from .encrypted_store import EncryptedBlobStore
from .memory import (
    MAX_CONTENT_CHARS,
    MAX_ENTRIES,
    UserMemoryEntry,
    _contains_injection,
    _valid_entry,
)
from .crypto import KeyRing
from .memory import FileUserMemoryStore


class EncryptedFileUserMemoryStore(FileUserMemoryStore):
    """Drop-in FileUserMemoryStore variant using authenticated encrypted records.

    Existing plaintext files are never silently ignored or overwritten. Migrate
    them explicitly before switching a deployment to this implementation.
    """

    def __init__(self, root: str | Path, *, keyring: KeyRing) -> None:
        super().__init__(root)
        self._vault = EncryptedBlobStore(self.root / ".encrypted-memory", keyring=keyring)

    def _read_sync(self, user_id: str) -> list[UserMemoryEntry]:
        payload = self._vault.get("memory", user_id, "entries")
        if payload is None:
            if self._file(user_id).exists():
                raise RuntimeError(
                    "Legacy plaintext memory exists; migrate it before enabling encrypted memory."
                )
            return []
        try:
            raw = json.loads(payload)
        except (UnicodeError, json.JSONDecodeError) as exc:
            raise ValueError("Encrypted memory payload is malformed.") from exc
        if not isinstance(raw, list):
            raise ValueError("Encrypted memory payload must be a list.")
        entries: list[UserMemoryEntry] = []
        for item in raw:
            if not _valid_entry(item) or _contains_injection(item["content"]):
                continue
            entries.append(UserMemoryEntry(**{
                **item,
                "content": item["content"][:MAX_CONTENT_CHARS],
                "confidence": max(0.0, min(1.0, float(item["confidence"]))),
            }))
        return entries[-MAX_ENTRIES:]

    def _write_sync(self, user_id: str, entries: list[UserMemoryEntry]) -> None:
        payload = json.dumps(
            [entry.__dict__ if hasattr(entry, "__dict__") else {
                "id": entry.id, "kind": entry.kind, "content": entry.content,
                "source": entry.source, "confidence": entry.confidence,
                "created_at": entry.created_at, "updated_at": entry.updated_at,
                "uses": entry.uses,
            } for entry in entries[-MAX_ENTRIES:]],
            ensure_ascii=False, separators=(",", ":"),
        ).encode("utf-8")
        self._vault.put("memory", user_id, "entries", payload)

    async def clear(self, user_id: str) -> None:
        async with self._lock(user_id):
            self._vault.delete("memory", user_id, "entries")
