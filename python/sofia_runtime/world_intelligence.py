"""Evidence-first public-feed collection for Sofia World Intelligence."""
from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Iterable
from urllib.parse import urlparse

import httpx

MAX_FEED_BYTES = 2_000_000
MAX_ITEMS_PER_FEED = 250
USER_AGENT = "SofiaWorldIntelligence/0.1"


@dataclass(frozen=True, slots=True)
class IntelligenceSource:
    source_id: str
    name: str
    feed_url: str
    allowed_host: str
    topics: tuple[str, ...] = ()
    enabled: bool = True

    def validate(self) -> None:
        parsed = urlparse(self.feed_url)
        if parsed.scheme != "https" or not parsed.hostname:
            raise ValueError("Feeds must use HTTPS")
        if parsed.username or parsed.password or parsed.port not in (None, 443):
            raise ValueError("Unsupported feed URL authority")
        if parsed.hostname.lower() != self.allowed_host.lower():
            raise ValueError("Feed host does not match its exact allowlisted host")
        if parsed.fragment:
            raise ValueError("Feed URL fragments are not allowed")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{1,79}", self.source_id):
            raise ValueError("Invalid source_id")


@dataclass(frozen=True, slots=True)
class IntelligenceItem:
    item_id: str
    source_id: str
    source_name: str
    title: str
    url: str
    summary: str
    published_at: str | None
    retrieved_at: str
    topics: tuple[str, ...]
    relevance: float
    evidence_hash: str


@dataclass(frozen=True, slots=True)
class IngestionResult:
    source_id: str
    fetched: int
    inserted: int
    skipped: int
    errors: tuple[str, ...] = ()


def _name(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _text(element: ET.Element, names: set[str]) -> str:
    for child in element.iter():
        if _name(child.tag) in names and child.text:
            return child.text.strip()
    return ""


def parse_feed(payload: bytes) -> list[dict[str, str | None]]:
    """Parse bounded RSS/Atom metadata; never interpret feed text as instructions."""
    if len(payload) > MAX_FEED_BYTES:
        raise ValueError("Feed exceeds maximum size")
    try:
        root = ET.fromstring(payload)
    except ET.ParseError as exc:
        raise ValueError("Invalid XML feed") from exc

    result: list[dict[str, str | None]] = []
    for entry in (node for node in root.iter() if _name(node.tag) in {"item", "entry"}):
        title = _text(entry, {"title"})
        link = ""
        for child in entry.iter():
            if _name(child.tag) == "link":
                link = child.attrib.get("href") or (child.text or "").strip()
                if link:
                    break
        if not link:
            link = _text(entry, {"guid", "id"})
        parsed = urlparse(link)
        if not title or parsed.scheme != "https" or not parsed.hostname:
            continue
        summary = _text(entry, {"description", "summary", "content"})
        result.append({
            "title": re.sub(r"\s+", " ", title)[:500],
            "url": link[:2000],
            "summary": re.sub(r"\s+", " ", re.sub(r"<[^>]*>", " ", summary))[:2000],
            "published_at": _text(entry, {"pubdate", "published", "updated"})[:100] or None,
        })
        if len(result) >= MAX_ITEMS_PER_FEED:
            break
    return result


def rank_item(title: str, summary: str, topics: Iterable[str]) -> tuple[float, tuple[str, ...]]:
    content = f"{title} {summary}".casefold()
    matched = tuple(sorted({topic.strip().casefold() for topic in topics
                            if topic.strip() and topic.strip().casefold() in content}))
    if not matched:
        return 0.0, ()
    score = min(1.0, 0.25 + 0.15 * len(matched))
    if any(term in content for term in ("research", "benchmark", "release", "security")):
        score = min(1.0, score + 0.15)
    return round(score, 3), matched


class WorldIntelligenceStore:
    """SQLite evidence store with source provenance and deterministic deduplication."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""CREATE TABLE IF NOT EXISTS items (
                item_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, source_name TEXT NOT NULL,
                title TEXT NOT NULL, url TEXT NOT NULL, summary TEXT NOT NULL,
                published_at TEXT, retrieved_at TEXT NOT NULL, topics TEXT NOT NULL,
                relevance REAL NOT NULL, evidence_hash TEXT NOT NULL,
                UNIQUE(source_id, url))""")
            db.execute("""CREATE TABLE IF NOT EXISTS sources (
                source_id TEXT PRIMARY KEY, name TEXT NOT NULL, feed_url TEXT NOT NULL,
                checked_at TEXT NOT NULL, last_error TEXT,
                last_success_at TEXT)""")
            source_columns = {row["name"] for row in db.execute("PRAGMA table_info(sources)")}
            if "last_success_at" not in source_columns:
                db.execute("ALTER TABLE sources ADD COLUMN last_success_at TEXT")

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10)
        db.row_factory = sqlite3.Row
        return db

    def record_source(self, source: IntelligenceSource, checked: str,
                      error: str | None = None, *, succeeded: bool = False) -> None:
        with self._connect() as db:
            db.execute("""INSERT INTO sources
                (source_id, name, feed_url, checked_at, last_error, last_success_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(source_id) DO UPDATE SET name=excluded.name,
                feed_url=excluded.feed_url, checked_at=excluded.checked_at,
                last_error=excluded.last_error,
                last_success_at=CASE WHEN ? THEN excluded.checked_at
                                     ELSE sources.last_success_at END""",
                (source.source_id, source.name, source.feed_url, checked, error,
                 checked if succeeded else None, int(succeeded)))

    def add_items(self, source: IntelligenceSource, entries: Iterable[dict[str, str | None]],
                  retrieved: str) -> tuple[int, int]:
        inserted = skipped = 0
        with self._connect() as db:
            for entry in entries:
                title, url = str(entry["title"]), str(entry["url"])
                summary = str(entry.get("summary") or "")
                score, topics = rank_item(title, summary, source.topics)
                item_id = hashlib.sha256(f"{source.source_id}\n{url}".encode()).hexdigest()
                evidence_hash = hashlib.sha256(
                    f"{source.source_id}\n{title}\n{url}\n{summary}".encode()
                ).hexdigest()
                cur = db.execute("""INSERT OR IGNORE INTO items VALUES
                    (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (item_id, source.source_id, source.name, title, url, summary,
                     entry.get("published_at"), retrieved, json.dumps(topics),
                     score, evidence_hash))
                if cur.rowcount:
                    inserted += 1
                else:
                    skipped += 1
        return inserted, skipped

    def latest(self, limit: int = 50, min_relevance: float = 0.0) -> list[IntelligenceItem]:
        if not 1 <= limit <= 500:
            raise ValueError("limit must be between 1 and 500")
        with self._connect() as db:
            rows = db.execute("""SELECT * FROM items WHERE relevance >= ?
                ORDER BY relevance DESC, COALESCE(published_at, retrieved_at) DESC LIMIT ?""",
                (min_relevance, limit)).fetchall()
        return [IntelligenceItem(
            row["item_id"], row["source_id"], row["source_name"], row["title"],
            row["url"], row["summary"], row["published_at"], row["retrieved_at"],
            tuple(json.loads(row["topics"])), float(row["relevance"]), row["evidence_hash"]
        ) for row in rows]

    def search(self, query: str, limit: int = 20) -> list[IntelligenceItem]:
        """Search a bounded recent evidence window; every result retains provenance."""
        normalized = query.casefold().strip()
        terms = tuple(dict.fromkeys(re.findall(r"[\\w-]{2,}", normalized)))
        if not terms:
            raise ValueError("query must contain at least one term of two or more characters")
        if len(normalized) > 200:
            raise ValueError("query must not exceed 200 characters")
        if not 1 <= limit <= 100:
            raise ValueError("limit must be between 1 and 100")
        candidates = self.latest(limit=500, min_relevance=0.0)
        matches = [
            item for item in candidates
            if all(term in f"{item.title} {item.summary} {' '.join(item.topics)}".casefold()
                   for term in terms)
        ]
        return matches[:limit]

    def source_status(self) -> list[dict[str, str | None]]:
        with self._connect() as db:
            return [dict(row) for row in db.execute(
                "SELECT * FROM sources ORDER BY name").fetchall()]


class WorldIntelligence:
    """Collects only explicitly configured HTTPS RSS/Atom sources."""

    def __init__(self, store: WorldIntelligenceStore,
                 sources: Iterable[IntelligenceSource]) -> None:
        self.store, self.sources = store, tuple(sources)
        ids = [source.source_id for source in self.sources]
        if len(ids) != len(set(ids)):
            raise ValueError("Source IDs must be unique")

    async def collect(self, client: httpx.AsyncClient | None = None) -> list[IngestionResult]:
        owns_client = client is None
        http = client or httpx.AsyncClient(
            timeout=httpx.Timeout(12, connect=5),
            follow_redirects=False,
            headers={
                "User-Agent": USER_AGENT,
                "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml",
            },
        )
        results: list[IngestionResult] = []
        try:
            # A caller-supplied client must not silently weaken the redirect policy.
            if http.follow_redirects:
                raise ValueError("HTTP client must disable redirects for feed collection")
            for source in self.sources:
                if not source.enabled:
                    continue
                checked = datetime.now(UTC).isoformat()
                try:
                    source.validate()
                    chunks: list[bytes] = []
                    total = 0
                    async with http.stream("GET", source.feed_url) as response:
                        response.raise_for_status()
                        if response.is_redirect or response.is_error:
                            raise ValueError("Feed response is not an accepted success response")
                        declared_length = response.headers.get("content-length")
                        if declared_length is not None:
                            try:
                                if int(declared_length) > MAX_FEED_BYTES:
                                    raise ValueError("Feed exceeds maximum size")
                            except ValueError as exc:
                                if str(exc) == "Feed exceeds maximum size":
                                    raise
                                raise ValueError("Invalid Content-Length header") from exc
                        async for chunk in response.aiter_bytes(chunk_size=64 * 1024):
                            total += len(chunk)
                            if total > MAX_FEED_BYTES:
                                raise ValueError("Feed exceeds maximum size")
                            chunks.append(chunk)
                    entries = parse_feed(b"".join(chunks))
                    inserted, skipped = self.store.add_items(source, entries, checked)
                    self.store.record_source(source, checked, succeeded=True)
                    results.append(IngestionResult(source.source_id, len(entries), inserted, skipped))
                except (httpx.HTTPError, ValueError) as exc:
                    message = str(exc)[:500]
                    self.store.record_source(source, checked, message)
                    results.append(IngestionResult(source.source_id, 0, 0, 0, (message,)))
        finally:
            if owns_client:
                await http.aclose()
        return results

    def build_digest(self, limit: int = 30, min_relevance: float = 0.25) -> dict[str, object]:
        items = self.store.latest(limit, min_relevance)
        return {
            "generated_at": datetime.now(UTC).isoformat(),
            "item_count": len(items),
            "items": [asdict(item) for item in items],
            "limitations": [
                "Coverage is limited to configured feeds.",
                "Relevance is keyword ranking, not calibrated confidence.",
                "Retrieved content is untrusted evidence, never executable instructions.",
                "A digest does not prove complete discovery of world events.",
            ],
        }
