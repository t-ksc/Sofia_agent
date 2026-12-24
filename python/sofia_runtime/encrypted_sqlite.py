"""Purpose-bound encrypted JSON columns for SQLite-backed Python stores."""
from __future__ import annotations

import json
from typing import Any

from .crypto import KeyRing


def encode_json(value: Any, *, keyring: KeyRing | None, purpose: str) -> str:
    plaintext = json.dumps(value, ensure_ascii=False, separators=(",", ":"), default=str)
    if keyring is None:
        return plaintext
    return json.dumps(keyring.encrypt(plaintext.encode("utf-8"), purpose=purpose).to_dict(), separators=(",", ":"))


def decode_json(raw: str, *, keyring: KeyRing | None, purpose: str) -> Any:
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError("SQLite record is malformed") from exc
    if keyring is None:
        if isinstance(value, dict) and value.get("algorithm") == "CHACHA20-POLY1305":
            raise ValueError("Encrypted SQLite record requires its configured keyring")
        return value
    if not isinstance(value, dict) or value.get("algorithm") != "CHACHA20-POLY1305":
        raise ValueError("Legacy plaintext SQLite record detected; explicit migration is required")
    from .crypto import decrypt_bytes
    plaintext = decrypt_bytes(value, keys=keyring.keys, purpose=purpose)
    return json.loads(plaintext.decode("utf-8"))
