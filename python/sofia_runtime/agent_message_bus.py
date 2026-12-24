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
    verify_stored_agent_message,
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
        def reuse_existing(db: sqlite3.Connection) -> str | None:
            existing = db.execute(
                """SELECT message_id, envelope_json FROM sofia_agent_messages
                   WHERE tenant_id=? AND army_id=? AND run_id=? AND sender_id=?
                     AND recipient_id=? AND idempotency_key=?""",
                (tenant_id, army_id, run_id, sender_id, recipient_id, idempotency_key),
            ).fetchone()
            if existing is None:
                return None
            try:
                stored = json.loads(existing[1])
            except (TypeError, json.JSONDecodeError) as exc:
                raise AgentMessageError("Existing idempotent message is corrupt") from exc
            if (
                not isinstance(stored, dict)
                or stored.get("tenant_id") != tenant_id
                or stored.get("army_id") != army_id
                or stored.get("run_id") != run_id
                or stored.get("sender_id") != sender_id
                or stored.get("recipient_id") != recipient_id
                or stored.get("payload") != payload
            ):
                raise AgentMessageError(
                    "Idempotency key was already used for a different message"
                )
            return str(existing[0])

        with self._connect() as db:
            existing_id = reuse_existing(db)
            if existing_id is not None:
                return existing_id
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
                existing_id = reuse_existing(db)
                if existing_id is not None:
                    return existing_id
                raise
        return str(envelope["message_id"])

    def recover_delivered(
        self, *, tenant_id: str, army_id: str, run_id: str,
        sender_id: str, recipient_id: str, message_id: str,
    ) -> dict[str, Any] | None:
        """Recover one previously delivered message without consuming its nonce again.

        Recovery is permitted only when the durable delivered receipt and replay
        record both exist in this database, and the original delivery timestamp
        was inside the signed validity interval. This does not authorize a new
        delivery or bypass the first-delivery replay guard.
        """
        if not isinstance(message_id, str) or not message_id.strip() or len(message_id) > 160:
            raise AgentMessageError("A bounded message ID is required")
        with self._connect() as db:
            row = db.execute(
                """SELECT m.envelope_json, m.delivered_at, r.expires_at, r.consumed_at
                   FROM sofia_agent_messages AS m
                   JOIN sofia_agent_message_replays AS r
                     ON r.tenant_id=m.tenant_id
                    AND r.sender_id=m.sender_id
                    AND r.message_id=m.message_id
                   WHERE m.message_id=? AND m.tenant_id=? AND m.army_id=?
                     AND m.run_id=? AND m.sender_id=? AND m.recipient_id=?
                     AND m.delivered_at IS NOT NULL AND m.rejected_at IS NULL""",
                (message_id, tenant_id, army_id, run_id, sender_id, recipient_id),
            ).fetchone()
        if row is None:
            return None
        try:
            envelope = json.loads(row[0])
        except (TypeError, json.JSONDecodeError) as exc:
            raise AgentMessageError("Stored recovery envelope JSON is corrupt") from exc
        if not isinstance(envelope, dict) or envelope.get("message_id") != message_id:
            raise AgentMessageError("Stored recovery message identity mismatch")
        if (
            envelope.get("expires_at") != row[2]
            or type(row[3]) is not int
            or row[3] > row[1]
            or row[1] - row[3] > 5
        ):
            raise AgentMessageError("Stored replay receipt does not match delivery record")
        payload = verify_stored_agent_message(
            envelope, keyring=self.keyring,
            expected_tenant_id=tenant_id, expected_army_id=army_id,
            expected_run_id=run_id, sender_id=sender_id,
            recipient_id=recipient_id, delivered_at=row[1],
        )
        return {"message_id": message_id, "payload": payload, "recovered": True}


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
            db = self._connect()
            try:
                db.execute("BEGIN IMMEDIATE")
                current = db.execute(
                    """SELECT envelope_json, delivered_at, rejected_at
                       FROM sofia_agent_messages WHERE message_id=?""",
                    (message_id,),
                ).fetchone()
                if current is None or current[1] is not None or current[2] is not None:
                    db.execute("ROLLBACK")
                    continue
                try:
                    envelope = json.loads(current[0])
                except (TypeError, json.JSONDecodeError) as exc:
                    raise AgentMessageError("stored envelope JSON is corrupt") from exc
                if not isinstance(envelope, dict) or envelope.get("sender_id") != sender_id:
                    raise AgentMessageError("stored sender does not match expected sender")
                payload = verify_and_consume_agent_message(
                    envelope, keyring=self.keyring, replay_guard=self.replay_guard,
                    expected_tenant_id=tenant_id, expected_army_id=army_id,
                    expected_run_id=run_id, recipient_id=recipient_id,
                    replay_connection=db,
                )
                changed = db.execute(
                    """UPDATE sofia_agent_messages SET delivered_at=?
                       WHERE message_id=? AND delivered_at IS NULL AND rejected_at IS NULL""",
                    (int(time.time()), message_id),
                ).rowcount
                if changed != 1:
                    raise AgentMessageError("Agent message delivery state changed concurrently")
                db.execute("COMMIT")
                received.append({"message_id": message_id, "payload": payload})
            except AgentMessageError as exc:
                if db.in_transaction:
                    db.execute("ROLLBACK")
                with self._connect() as quarantine_db:
                    quarantine_db.execute(
                        """UPDATE sofia_agent_messages
                           SET rejected_at=?, rejection_reason=?
                           WHERE message_id=? AND delivered_at IS NULL AND rejected_at IS NULL""",
                        (int(time.time()), str(exc)[:300], message_id),
                    )
            except Exception:
                if db.in_transaction:
                    db.execute("ROLLBACK")
                raise
            finally:
                db.close()
        return received
