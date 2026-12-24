from __future__ import annotations

import json

import pytest

from sofia_runtime import crypto
from sofia_runtime.encrypted_store import EncryptedBlobStore


def _native_available() -> bool:
    try:
        crypto._require_native()
    except RuntimeError:
        return False
    return True


pytestmark = pytest.mark.skipif(not _native_available(), reason="Rust extension not built")


def test_encrypted_blob_store_round_trip_and_owner_isolation(tmp_path) -> None:
    ring = crypto.KeyRing(active_key_id="k1", keys={"k1": crypto.random_key()})
    store = EncryptedBlobStore(tmp_path, keyring=ring)
    store.put("memory", "owner-a", "record-1", b"private memory")
    assert store.get("memory", "owner-a", "record-1") == b"private memory"
    assert store.get("memory", "owner-b", "record-1") is None
    assert store.get("browser-profile", "owner-a", "record-1") is None


def test_encrypted_blob_store_does_not_persist_plaintext(tmp_path) -> None:
    ring = crypto.KeyRing(active_key_id="k1", keys={"k1": crypto.random_key()})
    store = EncryptedBlobStore(tmp_path, keyring=ring)
    store.put("checkpoints", "owner", "run-1", b"highly confidential")
    files = list(tmp_path.rglob("*.json"))
    assert len(files) == 1
    assert b"highly confidential" not in files[0].read_bytes()
    assert json.loads(files[0].read_text())["algorithm"] == "CHACHA20-POLY1305"


def test_encrypted_blob_store_rejects_tampered_records(tmp_path) -> None:
    ring = crypto.KeyRing(active_key_id="k1", keys={"k1": crypto.random_key()})
    store = EncryptedBlobStore(tmp_path, keyring=ring)
    store.put("audit", "owner", "event-1", b"event")
    path = next(tmp_path.rglob("*.json"))
    envelope = json.loads(path.read_text())
    envelope["ciphertext"] = envelope["ciphertext"][:-2] + "AA"
    path.write_text(json.dumps(envelope))
    with pytest.raises(ValueError):
        store.get("audit", "owner", "event-1")


def test_encrypted_blob_store_supports_key_rotation(tmp_path) -> None:
    old_key, new_key = crypto.random_key(), crypto.random_key()
    old_ring = crypto.KeyRing(active_key_id="old", keys={"old": old_key})
    EncryptedBlobStore(tmp_path, keyring=old_ring).put("memory", "owner", "one", b"old data")
    rotated = crypto.KeyRing(active_key_id="new", keys={"old": old_key, "new": new_key})
    store = EncryptedBlobStore(tmp_path, keyring=rotated)
    assert store.get("memory", "owner", "one") == b"old data"
    store.put("memory", "owner", "two", b"new data")
    stored = json.loads(next(p for p in tmp_path.rglob("*.json") if store.get("memory", "owner", "two") == b"new data").read_text())
    assert stored["key_id"] == "new"


def test_encrypted_blob_store_rejects_empty_identity(tmp_path) -> None:
    ring = crypto.KeyRing(active_key_id="k1", keys={"k1": crypto.random_key()})
    store = EncryptedBlobStore(tmp_path, keyring=ring)
    with pytest.raises(ValueError):
        store.put("memory", "", "record", b"x")
