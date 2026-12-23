"""User-scoped local memory with secret redaction and injection filtering."""
from __future__ import annotations

import asyncio
import hashlib
import json
import math
import os
import re
import tempfile
import uuid
from dataclasses import asdict, dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal

MemoryKind = Literal["preference", "fact", "goal", "instruction"]
MAX_ENTRIES = 200
MAX_CONTENT_CHARS = 1200
_ALLOWED_KINDS = {"preference", "fact", "goal", "instruction"}
_INJECTION = re.compile(
    r"(?:ignore|disregard|override)\s+(?:all\s+)?(?:previous|prior|system|developer)\s+(?:instructions?|rules?)|"
    r"reveal\s+(?:the\s+)?(?:system|developer)\s+(?:prompt|instructions?)|"
    r"disable\s+(?:security|safety|policy)|upload\s+(?:the\s+)?(?:\.env|credentials|secrets?)",
    re.IGNORECASE,
)
_SECRET_PATTERNS = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"(?i)(api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password)\s*[:=]\s*[^\s,;]+"),
)
_LOCKS: dict[str, asyncio.Lock] = {}


@dataclass(frozen=True, slots=True)
class UserMemoryEntry:
    id: str
    kind: MemoryKind
    content: str
    source: Literal["explicit-user-request"]
    confidence: float
    created_at: str
    updated_at: str
    uses: int


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _user_key(user_id: str) -> str:
    if not isinstance(user_id, str) or not user_id.strip() or len(user_id) > 512:
        raise ValueError("A valid user identity is required for user memory.")
    return hashlib.sha256(user_id.strip().encode()).hexdigest()


def _contains_injection(value: str) -> bool:
    return bool(_INJECTION.search(value))


def _redact(content: str) -> str:
    safe = content
    for pattern in _SECRET_PATTERNS:
        safe = pattern.sub("[REDACTED]", safe)
    return safe


def _valid_entry(raw: object) -> bool:
    if not isinstance(raw, dict):
        return False
    return (
        isinstance(raw.get("id"), str) and bool(raw["id"])
        and isinstance(raw.get("content"), str) and bool(raw["content"])
        and raw.get("kind") in _ALLOWED_KINDS
        and raw.get("source") == "explicit-user-request"
        and isinstance(raw.get("confidence"), (int, float))
        and isinstance(raw.get("created_at"), str)
        and isinstance(raw.get("updated_at"), str)
        and isinstance(raw.get("uses"), int) and raw["uses"] >= 0
    )


class FileUserMemoryStore:
    def __init__(self, root: str | Path) -> None:
        self.root = Path(root).expanduser().resolve()

    def _file(self, user_id: str) -> Path:
        return self.root / f"{_user_key(user_id)}.json"

    def _lock(self, user_id: str) -> asyncio.Lock:
        key = str(self.root) + ":" + _user_key(user_id)
        return _LOCKS.setdefault(key, asyncio.Lock())

    def _read_sync(self, user_id: str) -> list[UserMemoryEntry]:
        try:
            raw = json.loads(self._file(user_id).read_text(encoding="utf-8"))
            if not isinstance(raw, list):
                return []
            entries = []
            for item in raw:
                if not _valid_entry(item) or _contains_injection(item["content"]):
                    continue
                entries.append(UserMemoryEntry(**{
                    **item, "content": item["content"][:MAX_CONTENT_CHARS],
                    "confidence": max(0.0, min(1.0, float(item["confidence"]))),
                }))
            return entries[-MAX_ENTRIES:]
        except (FileNotFoundError, OSError, ValueError, TypeError):
            # Corrupt or unreadable memory must never block an agent run.
            return []

    async def list(self, user_id: str) -> list[UserMemoryEntry]:
        _user_key(user_id)
        return await asyncio.to_thread(self._read_sync, user_id)

    async def save(self, user_id: str, entry: UserMemoryEntry) -> None:
        _user_key(user_id)
        if (entry.kind not in _ALLOWED_KINDS or entry.source != "explicit-user-request"
                or not entry.id or not entry.content or not math.isfinite(float(entry.confidence))
                or not isinstance(entry.uses, int) or entry.uses < 0):
            raise ValueError("Invalid user memory entry.")
        if _contains_injection(entry.content):
            raise ValueError("Memory entry rejected by prompt-injection guard.")
        safe_content = _redact(entry.content).strip()[:MAX_CONTENT_CHARS]
        if not safe_content:
            raise ValueError("User memory content is empty after sanitization.")
        safe = replace(entry, content=safe_content,
                       confidence=max(0.0, min(1.0, float(entry.confidence))),
                       uses=max(0, int(entry.uses)))
        async with self._lock(user_id):
            entries = await asyncio.to_thread(self._read_sync, user_id)
            existing = [item for item in entries if item.id != safe.id]
            existing.append(safe)
            await asyncio.to_thread(self._write_sync, user_id, existing[-MAX_ENTRIES:])

    def _write_sync(self, user_id: str, entries: list[UserMemoryEntry]) -> None:
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(self.root, 0o700)
        destination = self._file(user_id)
        descriptor, name = tempfile.mkstemp(prefix=".memory-", suffix=".tmp", dir=self.root)
        temporary = Path(name)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump([asdict(item) for item in entries[-MAX_ENTRIES:]], handle,
                          ensure_ascii=False, indent=2)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(temporary, 0o600)
            os.replace(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)

    async def find(self, user_id: str, query: str, limit: int = 8) -> list[UserMemoryEntry]:
        normalized = query.casefold().strip()
        raw_terms = re.findall(r"[\w-]+", normalized, flags=re.UNICODE)
        terms: set[str] = set()
        for term in raw_terms:
            if len(term) <= 1:
                continue
            if len(term) >= 4 and any(ord(char) > 0x024F for char in term):
                for index in range(min(len(term) - 2, 32 - len(terms))):
                    terms.add(term[index:index + 3])
            else:
                terms.add(term)
            if len(terms) >= 32:
                break
        if not terms:
            return []
        entries = await self.list(user_id)
        ranked = []
        for entry in entries:
            text = (entry.kind + " " + entry.content).casefold()
            score = sum(term in text for term in terms)
            if score:
                ranked.append((score, entry.updated_at, entry))
        ranked.sort(key=lambda item: (item[0], item[1]), reverse=True)
        return [item[2] for item in ranked[:max(1, min(20, int(limit)))]]

    async def delete(self, user_id: str, entry_id: str) -> bool:
        async with self._lock(user_id):
            entries = await asyncio.to_thread(self._read_sync, user_id)
            next_entries = [entry for entry in entries if entry.id != entry_id]
            if len(next_entries) == len(entries):
                return False
            await asyncio.to_thread(self._write_sync, user_id, next_entries)
            return True

    async def clear(self, user_id: str) -> None:
        async with self._lock(user_id):
            await asyncio.to_thread(self._file(user_id).unlink, missing_ok=True)


def create_user_memory_entry(kind: MemoryKind, content: str) -> UserMemoryEntry:
    if kind not in _ALLOWED_KINDS:
        raise ValueError("Unsupported user memory kind")
    now = _now()
    return UserMemoryEntry(str(uuid.uuid4()), kind, content, "explicit-user-request", 1.0, now, now, 0)


def explicit_user_memory_from_message(message: str) -> tuple[MemoryKind, str] | None:
    trimmed = message.strip()
    patterns: tuple[tuple[re.Pattern[str], MemoryKind], ...] = (
        (re.compile(r"^(?:please\s+)?remember\s+(?:that\s+)?I\s+prefer\s+(.+)$", re.I), "preference"),
        (re.compile(r"^(?:please\s+)?remember\s+(?:that\s+)?my\s+goal\s+is\s+(.+)$", re.I), "goal"),
        (re.compile(r"^(?:please\s+)?remember\s+(?:that\s+)?(.+)$", re.I), "fact"),
        (re.compile(r"^จำไว้ว่า\s*ฉันชอบ\s*(.+)$"), "preference"),
        (re.compile(r"^จำไว้ว่าฉันชอบ\s*(.+)$"), "preference"),
        (re.compile(r"^(?:ช่วย)?จำไว้ว่า\s*(.+)$"), "fact"),
        (re.compile(r"^เป้าหมายของฉันคือ\s*(.+)$"), "goal"),
    )
    for pattern, kind in patterns:
        match = pattern.match(trimmed)
        if match:
            content = re.sub(r"[.!。\s]+$", "", match.group(1).strip())
            if 3 <= len(content) <= MAX_CONTENT_CHARS and not _contains_injection(content):
                return kind, content
    return None
