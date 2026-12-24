"""Purpose-bound encrypted JSON columns for SQLite-backed Python stores."""
from __future__ import annotations

import json
import os
import stat
from pathlib import Path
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


def secure_sqlite_path(database: str) -> None:
    """Create/tighten a local SQLite file and its directory/sidecars on POSIX."""
    if database == ":memory:" or os.name == "nt":
        return
    path = Path(database).expanduser().absolute()
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path.parent, 0o700)
    try:
        info = path.lstat()
    except FileNotFoundError:
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        os.close(descriptor)
        info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode):
        raise ValueError("SQLite storage path must be a regular file, not a symbolic link")
    os.chmod(path, 0o600)
    for suffix in ("-wal", "-shm"):
        sidecar = Path(str(path) + suffix)
        try:
            sidecar_info = sidecar.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(sidecar_info.st_mode) or stat.S_ISLNK(sidecar_info.st_mode):
            raise ValueError("SQLite sidecar must be a regular file")
        os.chmod(sidecar, 0o600)
