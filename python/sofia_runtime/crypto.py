"""High-level authenticated encryption facade backed by Sofia's Rust native core.

This module intentionally fails closed when the native extension is unavailable. It
never silently substitutes a home-grown or weaker cryptographic implementation.
"""
from __future__ import annotations

import base64
import hmac
from dataclasses import dataclass
from typing import Mapping

try:
    from ._sofia_core import (
        decrypt_aead_py as _decrypt,
        derive_key_py as _derive,
        encrypt_aead_py as _encrypt,
        hmac_sha256_py as _hmac,
        random_bytes_py as _random,
    )
except ImportError as exc:  # pragma: no cover - exercised in packaging integration
    _NATIVE_IMPORT_ERROR: ImportError | None = exc
else:
    _NATIVE_IMPORT_ERROR = None


ENVELOPE_VERSION = 1
ALGORITHM = "CHACHA20-POLY1305"
NONCE_BYTES = 12
KEY_BYTES = 32
SALT_BYTES = 16


def _require_native() -> None:
    if _NATIVE_IMPORT_ERROR is not None:
        raise RuntimeError(
            "Sofia Rust cryptographic core is unavailable; build/install the project "
            "with maturin before using cryptographic storage."
        ) from _NATIVE_IMPORT_ERROR


def random_key() -> bytes:
    _require_native()
    return bytes(_random(KEY_BYTES))


def derive_subkey(master_key: bytes, *, salt: bytes, purpose: str) -> bytes:
    _require_native()
    if not purpose or len(purpose) > 128:
        raise ValueError("purpose must contain 1..128 characters")
    return bytes(_derive(master_key, salt, ("sofia/v1/" + purpose).encode()))


def _aad(purpose: str, version: int = ENVELOPE_VERSION) -> bytes:
    if not purpose or len(purpose) > 128:
        raise ValueError("purpose must contain 1..128 characters")
    return f"sofia:envelope:{version}:{purpose}".encode()


@dataclass(frozen=True, slots=True)
class EncryptedEnvelope:
    version: int
    algorithm: str
    key_id: str
    nonce: str
    ciphertext: str

    def to_dict(self) -> dict[str, object]:
        return {
            "version": self.version,
            "algorithm": self.algorithm,
            "key_id": self.key_id,
            "nonce": self.nonce,
            "ciphertext": self.ciphertext,
        }


def encrypt_bytes(plaintext: bytes, *, key: bytes, key_id: str, purpose: str) -> EncryptedEnvelope:
    _require_native()
    if len(key) != KEY_BYTES:
        raise ValueError("encryption key must be exactly 32 bytes")
    if not key_id or len(key_id) > 128:
        raise ValueError("key_id must contain 1..128 characters")
    nonce = bytes(_random(NONCE_BYTES))
    ciphertext = bytes(_encrypt(key, nonce, plaintext, _aad(purpose)))
    return EncryptedEnvelope(
        version=ENVELOPE_VERSION,
        algorithm=ALGORITHM,
        key_id=key_id,
        nonce=base64.urlsafe_b64encode(nonce).decode("ascii"),
        ciphertext=base64.urlsafe_b64encode(ciphertext).decode("ascii"),
    )


def decrypt_bytes(envelope: EncryptedEnvelope | Mapping[str, object], *, keys: Mapping[str, bytes], purpose: str) -> bytes:
    _require_native()
    values = envelope.to_dict() if isinstance(envelope, EncryptedEnvelope) else envelope
    if values.get("version") != ENVELOPE_VERSION or values.get("algorithm") != ALGORITHM:
        raise ValueError("unsupported encrypted envelope version or algorithm")
    key_id = values.get("key_id")
    if not isinstance(key_id, str) or key_id not in keys:
        raise ValueError("unknown encryption key id")
    key = keys[key_id]
    if len(key) != KEY_BYTES:
        raise ValueError("encryption key must be exactly 32 bytes")
    try:
        nonce = base64.urlsafe_b64decode(str(values["nonce"]).encode("ascii"))
        ciphertext = base64.urlsafe_b64decode(str(values["ciphertext"]).encode("ascii"))
    except (KeyError, ValueError, UnicodeEncodeError) as exc:
        raise ValueError("malformed encrypted envelope") from exc
    if len(nonce) != NONCE_BYTES:
        raise ValueError("malformed encrypted envelope nonce")
    return bytes(_decrypt(key, nonce, ciphertext, _aad(purpose)))


def sign_bytes(message: bytes, *, key: bytes) -> bytes:
    """Return a SHA-256 HMAC for integrity/authentication, not encryption."""
    _require_native()
    return bytes(_hmac(key, message))


def verify_signature(message: bytes, signature: bytes, *, key: bytes) -> bool:
    expected = sign_bytes(message, key=key)
    return hmac.compare_digest(expected, signature)


@dataclass(frozen=True, slots=True)
class KeyRing:
    """In-memory key lookup for rotation; persistence belongs in a KMS/secret manager."""
    active_key_id: str
    keys: Mapping[str, bytes]

    def __post_init__(self) -> None:
        if self.active_key_id not in self.keys:
            raise ValueError("active key id must exist in key map")
        if any(len(key) != KEY_BYTES for key in self.keys.values()):
            raise ValueError("all key-ring entries must be 32 bytes")

    def encrypt(self, plaintext: bytes, *, purpose: str) -> EncryptedEnvelope:
        return encrypt_bytes(plaintext, key=self.keys[self.active_key_id], key_id=self.active_key_id, purpose=purpose)

    def decrypt(self, envelope: EncryptedEnvelope | Mapping[str, object], *, purpose: str) -> bytes:
        return decrypt_bytes(envelope, keys=self.keys, purpose=purpose)
