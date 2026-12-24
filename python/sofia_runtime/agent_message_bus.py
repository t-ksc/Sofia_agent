"""Durable, authenticated Agent Army message transport.

This is a single-host SQLite adapter. It authenticates sender/audience/scope and
prevents replay; it does not grant tools or authorize side effects.
"""
from __future__ import annotations

import base64
import binascii
import json
import sqlite3
import time
from pathlib import Path
from typing import Any

from .agent_identity import (
    AgentMessageError,
    AgentMessageKeyring,
    SQLiteReplayGuard,
    create_agent_message,
    verify_and_consume_agent_message,
)


def keyring_from_json(raw: str) -> AgentMessageKeyring:
    """Load a strict keyring document from a deployment secret.

    Format: {"agents":{"agent-id":{"active_key_id":"v1",
             "keys":{"v1":"<base64-encoded-32+-byte-secret>"}}}}
    """
    if not isinstance(raw, str) or not raw:
        raise AgentMessageError("Agent message keyring secret is not configured")
    try:
        document = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise AgentMessageError("Agent message keyring secret is not valid JSON") from exc
    if not isinstance(document, dict) or set(document) != {"agents"}:
        raise AgentMessageError("Agent message keyring document has unknown fields")
    agents = document["agents"]
    if not isinstance(agents, dict) or not agents:
        raise AgentMessageError("Agent message keyring must contain agents")
    keys: dict[str, dict[str, bytes]] = {}
    active: dict[str, str] = {}
    for agent_id, entry in agents.items():
        if not isinstance(entry, dict) or set(entry) != {"active_key_id", "keys"}:
            raise AgentMessageError("Each agent keyring entry must define active_key_id and keys")
        key_map = entry["keys"]
        active_id = entry["active_key_id"]
        if not isinstance(active_id, str) or not isinstance(key_map, dict) or not key_map:
            raise AgentMessageError("Agent keyring entry is malformed")
        keys[agent_id] = {}
        active[agent_id] = active_id
        for key_id, encoded in key_map.items():
            if not isinstance(encoded, str):
                raise AgentMessageError("Agent message keys must be base64 strings")
            try:
                decoded = base64.b64decode(encoded, validate=True)
            except (ValueError, binascii.Error) as exc:
                raise AgentMessageError("Agent message key is not valid base64") from exc
            keys[agent_id][key_id] = decoded
    return AgentMessageKeyring(keys, active)


class SQLiteAgentMessageBus:
    """Durable local outbox/inbox with atomic replay protection.

    All workers on one host must share this database file. This adapter is not
    safe for multiple Railway hosts; use a shared transactional database before
    enabling multi-replica execution.
    """

    def __init__(self, database: str, keyring: AgentMessageKeyring) -> None:
        self.database = str(Path(database))
        self.keyring = keyring
        self.replay_guard = SQLiteReplayGuard(self.database)
        path = Path(self.database)
        if path.is_symlink() or (path.exists() and not path.is_file()):
            raise AgentMessageError("Agent message database must be a regular non-symlink file")
        with self._connect() as db:
            db.execute(
                """CREATE TABLE IF NOT EXISTS sofia_agent_messages (
                    message_id TEXT PRIMARY KEY,
                    tenant_id TEXT NOT NULL,
                    army_id TEXT NOT NULL,
                    run_id TEXT NOT NULL,
                    sender_id TEXT NOT NULL,
                    recipient_id TEXT NOT NULL,
                    idempotency_key TEXT NOT NULL,
                    envelope_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    delivered_at INTEGER,
                    rejected_at INTEGER,
                    rejection_reason TEXT,
                    UNIQUE (tenant_id, army_id, run_id, sender_id, recipient_id, idempotency_key)
                )"""
            )
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_agent_messages_inbox "
                "ON sofia_agent_messages(tenant_id, army_id, run_id, sender_id, recipient_id, delivered_at, created_at)"
            )

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    def send(
        self, *, tenant_id: str, army_id: str, run_id: str,
        sender_id: str, recipient_id: str, payload: Any,
        idempotency_key: str, ttl_seconds: int = 600,
    ) -> str:
        if not isinstance(idempotency_key, str) or not idempotency_key.strip() or len(idempotency_key) > 200:
            raise AgentMessageError("A bounded idempotency key is required")
        with self._connect() as db:
            existing = db.execute(
                """SELECT message_id FROM sofia_agent_messages
                   WHERE tenant_id=? AND army_id=? AND run_id=? AND sender_id=?
                     AND recipient_id=? AND idempotency_key=?""",
                (tenant_id, army_id, run_id, sender_id, recipient_id, idempotency_key),
            ).fetchone()
            if existing:
                return str(existing[0])
        envelope = create_agent_message(
            keyring=self.keyring, tenant_id=tenant_id, army_id=army_id,
            run_id=run_id, sender_id=sender_id, recipient_id=recipient_id,
            payload=payload, ttl_seconds=ttl_seconds,
        )
        encoded = json.dumps(envelope, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        with self._connect() as db:
            try:
                db.execute(
                    """INSERT INTO sofia_agent_messages
                       (message_id, tenant_id, army_id, run_id, sender_id, recipient_id,
                        idempotency_key, envelope_json, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (envelope["message_id"], tenant_id, army_id, run_id, sender_id,
                     recipient_id, idempotency_key, encoded, int(time.time())),
                )
            except sqlite3.IntegrityError:
                row = db.execute(
                    """SELECT message_id FROM sofia_agent_messages
                       WHERE tenant_id=? AND army_id=? AND run_id=? AND sender_id=?
                         AND recipient_id=? AND idempotency_key=?""",
                    (tenant_id, army_id, run_id, sender_id, recipient_id, idempotency_key),
                ).fetchone()
                if row:
                    return str(row[0])
                raise
        return str(envelope["message_id"])

    def receive(
        self, *, tenant_id: str, army_id: str, run_id: str,
        sender_id: str, recipient_id: str, limit: int = 16,
    ) -> list[dict[str, Any]]:
        if not 1 <= limit <= 64:
            raise AgentMessageError("Inbox receive limit must be between 1 and 64")
        with self._connect() as db:
            rows = db.execute(
                """SELECT message_id, envelope_json FROM sofia_agent_messages
                   WHERE tenant_id=? AND army_id=? AND run_id=? AND sender_id=? AND recipient_id=?
                     AND delivered_at IS NULL AND rejected_at IS NULL
                   ORDER BY created_at, message_id LIMIT ?""",
                (tenant_id, army_id, run_id, sender_id, recipient_id, limit),
            ).fetchall()
        received: list[dict[str, Any]] = []
        for message_id, encoded in rows:
            try:
                envelope = json.loads(encoded)
            except (TypeError, json.JSONDecodeError):
                with self._connect() as db:
                    db.execute(
                        """UPDATE sofia_agent_messages
                           SET rejected_at=?, rejection_reason=?
                           WHERE message_id=? AND delivered_at IS NULL AND rejected_at IS NULL""",
                        (int(time.time()), "stored envelope JSON is corrupt", message_id),
                    )
                continue
            if not isinstance(envelope, dict) or envelope.get("sender_id") != sender_id:
                with self._connect() as db:
                    db.execute(
                        """UPDATE sofia_agent_messages
                           SET rejected_at=?, rejection_reason=?
                           WHERE message_id=? AND delivered_at IS NULL AND rejected_at IS NULL""",
                        (int(time.time()), "stored sender does not match expected sender", message_id),
                    )
                continue
            try:
                payload = verify_and_consume_agent_message(
                    envelope, keyring=self.keyring, replay_guard=self.replay_guard,
                    expected_tenant_id=tenant_id, expected_army_id=army_id,
                    expected_run_id=run_id, recipient_id=recipient_id,
                )
            except AgentMessageError as exc:
                # Quarantine invalid or already-consumed envelopes so a poison row
                # cannot block every later message in this recipient's inbox.
                with self._connect() as db:
                    db.execute(
                        """UPDATE sofia_agent_messages
                           SET rejected_at=?, rejection_reason=?
                           WHERE message_id=? AND delivered_at IS NULL AND rejected_at IS NULL""",
                        (int(time.time()), str(exc)[:300], message_id),
                    )
                continue
            with self._connect() as db:
                changed = db.execute(
                    """UPDATE sofia_agent_messages SET delivered_at=?
                       WHERE message_id=? AND delivered_at IS NULL""",
                    (int(time.time()), message_id),
                ).rowcount
            if changed != 1:
                raise AgentMessageError("Agent message delivery state changed concurrently")
            received.append({"message_id": message_id, "payload": payload})
        return received
