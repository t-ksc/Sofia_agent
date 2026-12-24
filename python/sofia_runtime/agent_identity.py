"""Authenticated, tenant-scoped Agent Army messages with durable replay protection.

HMAC keys are scoped to an agent identity. This module authenticates messages; it
never grants tool permissions. The receiving Brain must still authorize every action.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any, Mapping


class AgentMessageError(ValueError):
    """An agent message is invalid, unauthenticated, expired, or replayed."""


REPLAY_RECEIPT_RETENTION_SECONDS = 7 * 24 * 60 * 60


def _canonical(value: Any) -> bytes:
    try:
        return json.dumps(
            value, ensure_ascii=False, sort_keys=True, separators=(",", ":"),
            allow_nan=False,
        ).encode("utf-8")
    except (TypeError, ValueError) as exc:
        raise AgentMessageError("Agent message contains non-canonical data") from exc


def _valid_identity(value: str, label: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 160:
        raise AgentMessageError(f"Invalid {label}")
    return value


class SQLiteReplayGuard:
    """A shared, durable single-host replay guard.

    Use the same database file for every worker process that can receive messages
    for this Sofia deployment. For multi-host deployments, replace this adapter
    with a transactional shared database implementing the same consume_once contract.
    """

    def __init__(self, database: str) -> None:
        self.database = str(Path(database))
        path = Path(self.database)
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        if path.is_symlink():
            raise AgentMessageError("Replay database must not be a symlink")
        if path.exists() and not path.is_file():
            raise AgentMessageError("Replay database must be a regular file")
        with self._connect() as db:
            db.execute(
                """CREATE TABLE IF NOT EXISTS sofia_agent_message_replays (
                    tenant_id TEXT NOT NULL,
                    sender_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    expires_at INTEGER NOT NULL,
                    consumed_at INTEGER NOT NULL,
                    PRIMARY KEY (tenant_id, sender_id, message_id)
                )"""
            )
            db.execute(
                "CREATE INDEX IF NOT EXISTS sofia_agent_replay_expiry "
                "ON sofia_agent_message_replays(expires_at)"
            )
        if os.name == "posix":
            os.chmod(self.database, 0o600)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    def consume_once(
        self, *, tenant_id: str, sender_id: str, message_id: str,
        expires_at: int, now: int,
        connection: sqlite3.Connection | None = None,
    ) -> None:
        """Record a message once; optionally join the caller's SQLite transaction."""
        if connection is not None:
            try:
                connection.execute(
                    "DELETE FROM sofia_agent_message_replays WHERE expires_at < ?",
                    (now - REPLAY_RECEIPT_RETENTION_SECONDS,),
                )
                connection.execute(
                    """INSERT INTO sofia_agent_message_replays
                       (tenant_id, sender_id, message_id, expires_at, consumed_at)
                       VALUES (?, ?, ?, ?, ?)""",
                    (tenant_id, sender_id, message_id, expires_at, now),
                )
            except sqlite3.IntegrityError as exc:
                raise AgentMessageError("Agent message replay detected") from exc
            return
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                self.consume_once(
                    tenant_id=tenant_id, sender_id=sender_id, message_id=message_id,
                    expires_at=expires_at, now=now, connection=db,
                )
                db.execute("COMMIT")
            except Exception:
                db.execute("ROLLBACK")
                raise


class AgentMessageKeyring:
    """Per-agent HMAC keyring; retain old keys during a rotation window."""

    def __init__(
        self, keys: Mapping[str, Mapping[str, bytes]],
        active_key_ids: Mapping[str, str],
    ) -> None:
        if not keys:
            raise AgentMessageError("Agent message keyring is empty")
        self.keys: dict[str, dict[str, bytes]] = {}
        self.active_key_ids = dict(active_key_ids)
        for agent_id, versions in keys.items():
            _valid_identity(agent_id, "agent ID")
            if not versions:
                raise AgentMessageError("Agent has no message verification keys")
            self.keys[agent_id] = {}
            for key_id, key in versions.items():
                _valid_identity(key_id, "key ID")
                if not isinstance(key, bytes) or len(key) < 32:
                    raise AgentMessageError("Agent HMAC keys must contain at least 32 bytes")
                self.keys[agent_id][key_id] = key
            active = self.active_key_ids.get(agent_id)
            if active not in self.keys[agent_id]:
                raise AgentMessageError("Agent active signing key is unavailable")

    def signing_key(self, agent_id: str) -> tuple[str, bytes]:
        key_id = self.active_key_ids.get(agent_id)
        key = self.keys.get(agent_id, {}).get(key_id or "")
        if key is None:
            raise AgentMessageError("Agent signing identity is not configured")
        return key_id, key

    def verification_key(self, agent_id: str, key_id: str) -> bytes:
        key = self.keys.get(agent_id, {}).get(key_id)
        if key is None:
            raise AgentMessageError("Unknown agent identity or key ID")
        return key


def _signed_fields(envelope: Mapping[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in envelope.items() if key != "signature"}


def create_agent_message(
    *, keyring: AgentMessageKeyring, tenant_id: str, army_id: str,
    run_id: str, sender_id: str, recipient_id: str, payload: Any,
    ttl_seconds: int = 120, now: int | None = None,
) -> dict[str, Any]:
    for value, label in (
        (tenant_id, "tenant ID"), (army_id, "army ID"), (run_id, "run ID"),
        (sender_id, "sender ID"), (recipient_id, "recipient ID"),
    ):
        _valid_identity(value, label)
    if not 1 <= ttl_seconds <= 3600:
        raise AgentMessageError("Agent message TTL must be between 1 and 3600 seconds")
    payload_bytes = _canonical(payload)
    if len(payload_bytes) > 64 * 1024:
        raise AgentMessageError("Agent message payload exceeds 64 KiB")
    issued_at = int(time.time()) if now is None else int(now)
    key_id, key = keyring.signing_key(sender_id)
    envelope: dict[str, Any] = {
        "version": 1,
        "algorithm": "HMAC-SHA256",
        "key_id": key_id,
        "tenant_id": tenant_id,
        "army_id": army_id,
        "run_id": run_id,
        "sender_id": sender_id,
        "recipient_id": recipient_id,
        "message_id": str(uuid.uuid4()),
        "issued_at": issued_at,
        "expires_at": issued_at + ttl_seconds,
        "payload": payload,
    }
    envelope["signature"] = hmac.new(key, _canonical(envelope), hashlib.sha256).hexdigest()
    return envelope


def verify_stored_agent_message(
    envelope: Mapping[str, Any], *, keyring: AgentMessageKeyring,
    expected_tenant_id: str, expected_army_id: str, expected_run_id: str,
    sender_id: str, recipient_id: str, delivered_at: int,
) -> Any:
    """Re-verify an already accepted inbox envelope without consuming its nonce.

    This is only for recovery of a durable receipt. The caller must prove that
    the same message was previously delivered and replay-consumed in the same
    transaction. The original delivery timestamp must fall inside the signed
    validity interval; recovery does not extend the message's authority.
    """
    required = {
        "version", "algorithm", "key_id", "tenant_id", "army_id", "run_id",
        "sender_id", "recipient_id", "message_id", "issued_at", "expires_at",
        "payload", "signature",
    }
    if not isinstance(envelope, Mapping) or set(envelope) != required:
        raise AgentMessageError("Stored agent message envelope has missing or unknown fields")
    if type(envelope["version"]) is not int or envelope["version"] != 1 or envelope["algorithm"] != "HMAC-SHA256":
        raise AgentMessageError("Unsupported stored agent message envelope")
    tenant = _valid_identity(envelope["tenant_id"], "tenant ID")
    army = _valid_identity(envelope["army_id"], "army ID")
    run = _valid_identity(envelope["run_id"], "run ID")
    sender = _valid_identity(envelope["sender_id"], "sender ID")
    recipient = _valid_identity(envelope["recipient_id"], "recipient ID")
    message_id = _valid_identity(envelope["message_id"], "message ID")
    key_id = _valid_identity(envelope["key_id"], "key ID")
    issued_at, expires_at = envelope["issued_at"], envelope["expires_at"]
    if type(issued_at) is not int or type(expires_at) is not int:
        raise AgentMessageError("Stored agent message timestamps must be integers")
    if expires_at <= issued_at or expires_at - issued_at > 3600:
        raise AgentMessageError("Invalid stored agent message validity interval")
    if type(delivered_at) is not int or not issued_at <= delivered_at < expires_at:
        raise AgentMessageError("Stored delivery timestamp is outside message validity")
    if (
        tenant != expected_tenant_id or army != expected_army_id
        or run != expected_run_id or sender != sender_id or recipient != recipient_id
    ):
        raise AgentMessageError("Stored agent message scope or audience mismatch")
    if len(_canonical(envelope["payload"])) > 64 * 1024:
        raise AgentMessageError("Stored agent message payload exceeds 64 KiB")
    signature = envelope["signature"]
    if not isinstance(signature, str) or len(signature) != 64:
        raise AgentMessageError("Malformed stored agent message signature")
    key = keyring.verification_key(sender, key_id)
    expected = hmac.new(key, _canonical(_signed_fields(envelope)), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected):
        raise AgentMessageError("Stored agent message signature verification failed")
    return envelope["payload"]


def verify_and_consume_agent_message(
    envelope: Mapping[str, Any], *, keyring: AgentMessageKeyring,
    replay_guard: SQLiteReplayGuard, expected_tenant_id: str,
    expected_army_id: str, expected_run_id: str, recipient_id: str,
    now: int | None = None, max_clock_skew_seconds: int = 30,
    replay_connection: sqlite3.Connection | None = None,
) -> Any:
    """Verify identity, audience, scope, expiry and signature before consuming nonce."""
    current = int(time.time()) if now is None else int(now)
    required = {
        "version", "algorithm", "key_id", "tenant_id", "army_id", "run_id",
        "sender_id", "recipient_id", "message_id", "issued_at", "expires_at",
        "payload", "signature",
    }
    if set(envelope) != required:
        raise AgentMessageError("Agent message envelope has missing or unknown fields")
    if type(envelope["version"]) is not int or envelope["version"] != 1 or envelope["algorithm"] != "HMAC-SHA256":
        raise AgentMessageError("Unsupported agent message envelope")
    tenant_id = _valid_identity(envelope["tenant_id"], "tenant ID")
    army_id = _valid_identity(envelope["army_id"], "army ID")
    run_id = _valid_identity(envelope["run_id"], "run ID")
    sender_id = _valid_identity(envelope["sender_id"], "sender ID")
    actual_recipient = _valid_identity(envelope["recipient_id"], "recipient ID")
    message_id = _valid_identity(envelope["message_id"], "message ID")
    key_id = _valid_identity(envelope["key_id"], "key ID")
    if (
        type(envelope["issued_at"]) is not int
        or type(envelope["expires_at"]) is not int
    ):
        raise AgentMessageError("Agent message timestamps must be integers")
    issued_at, expires_at = envelope["issued_at"], envelope["expires_at"]
    if expires_at <= issued_at or expires_at - issued_at > 3600:
        raise AgentMessageError("Invalid agent message validity interval")
    if (
        not 0 <= max_clock_skew_seconds <= 300
        or issued_at > current + max_clock_skew_seconds
        or expires_at <= current
    ):
        raise AgentMessageError("Agent message is not currently valid")
    if (
        tenant_id != expected_tenant_id or army_id != expected_army_id
        or run_id != expected_run_id or actual_recipient != recipient_id
    ):
        raise AgentMessageError("Agent message tenant, army, run, or recipient mismatch")
    if len(_canonical(envelope["payload"])) > 64 * 1024:
        raise AgentMessageError("Agent message payload exceeds 64 KiB")
    signature = envelope["signature"]
    if not isinstance(signature, str) or len(signature) != 64:
        raise AgentMessageError("Malformed agent message signature")
    key = keyring.verification_key(sender_id, key_id)
    expected = hmac.new(key, _canonical(_signed_fields(envelope)), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected):
        raise AgentMessageError("Agent message signature verification failed")
    replay_guard.consume_once(
        tenant_id=tenant_id, sender_id=sender_id, message_id=message_id,
        expires_at=expires_at, now=current, connection=replay_connection,
    )
    return envelope["payload"]
