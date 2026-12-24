"""Authenticated encrypted file records for Sofia subsystems.

The store is deliberately separate from existing plaintext stores: callers opt in
explicitly and supply keys from a secret manager/KMS. Authentication failures and
unknown key IDs are raised, never converted into empty records.
"""
from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Mapping

from .crypto import EncryptedEnvelope, KeyRing


class EncryptedBlobStore:
    """Small owner- and namespace-scoped encrypted record store.

    Use distinct namespaces for memory, browser profiles, device credentials,
    checkpoints, and other data classes. Principal and record identifiers are
    hashed for filesystem paths and bound into AEAD associated data.
    """

    def __init__(self, root: str | Path, *, keyring: KeyRing) -> None:
        self.root = Path(root).expanduser().resolve()
        self.keyring = keyring

    @staticmethod
    def _identity(value: str, label: str) -> str:
        if not isinstance(value, str) or not value.strip() or len(value) > 512:
            raise ValueError(f"{label} must contain 1..512 characters")
        return value.strip()

    def _purpose(self, namespace: str, principal_id: str, record_id: str) -> str:
        namespace = self._identity(namespace, "namespace")
        principal_id = self._identity(principal_id, "principal_id")
        record_id = self._identity(record_id, "record_id")
        # Hash identifiers in the context so arbitrary user input cannot alter
        # envelope framing or leak identifiers through envelope metadata.
        import hashlib

        owner = hashlib.sha256(principal_id.encode()).hexdigest()
        record = hashlib.sha256(record_id.encode()).hexdigest()
        return f"blob:{namespace}:{owner}:{record}"

    def _path(self, namespace: str, principal_id: str, record_id: str) -> Path:
        import hashlib

        purpose = self._purpose(namespace, principal_id, record_id)
        return self.root / hashlib.sha256(purpose.encode()).hexdigest()[:2] / (
            hashlib.sha256(purpose.encode()).hexdigest() + ".json"
        )

    def put(self, namespace: str, principal_id: str, record_id: str, plaintext: bytes) -> None:
        if not isinstance(plaintext, bytes):
            raise TypeError("plaintext must be bytes")
        purpose = self._purpose(namespace, principal_id, record_id)
        envelope = self.keyring.encrypt(plaintext, purpose=purpose)
        destination = self._path(namespace, principal_id, record_id)
        destination.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(destination.parent, 0o700)
        descriptor, temporary_name = tempfile.mkstemp(prefix=".sofia-crypto-", dir=destination.parent)
        temporary = Path(temporary_name)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump(envelope.to_dict(), handle, separators=(",", ":"))
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(temporary, 0o600)
            os.replace(temporary, destination)
        finally:
            temporary.unlink(missing_ok=True)

    def get(self, namespace: str, principal_id: str, record_id: str) -> bytes | None:
        purpose = self._purpose(namespace, principal_id, record_id)
        path = self._path(namespace, principal_id, record_id)
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return None
        except (OSError, UnicodeError, json.JSONDecodeError) as exc:
            raise ValueError("encrypted record is unreadable or malformed") from exc
        if not isinstance(raw, dict):
            raise ValueError("encrypted record envelope must be an object")
        return self.keyring.decrypt(raw, purpose=purpose)

    def delete(self, namespace: str, principal_id: str, record_id: str) -> bool:
        path = self._path(namespace, principal_id, record_id)
        try:
            path.unlink()
            return True
        except FileNotFoundError:
            return False
