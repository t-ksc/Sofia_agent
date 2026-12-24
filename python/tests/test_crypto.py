from __future__ import annotations

import pytest

from sofia_runtime import crypto


def _native_available() -> bool:
    try:
        crypto._require_native()
    except RuntimeError:
        return False
    return True


pytestmark = pytest.mark.skipif(not _native_available(), reason="Rust extension not built")


def test_envelope_round_trip_and_context_binding() -> None:
    key = crypto.random_key()
    envelope = crypto.encrypt_bytes(b"agent memory", key=key, key_id="k1", purpose="memory:tenant-1")
    assert crypto.decrypt_bytes(envelope, keys={"k1": key}, purpose="memory:tenant-1") == b"agent memory"
    with pytest.raises(ValueError, match="authentication failed"):
        crypto.decrypt_bytes(envelope, keys={"k1": key}, purpose="memory:tenant-2")


def test_tampering_is_rejected() -> None:
    key = crypto.random_key()
    envelope = crypto.encrypt_bytes(b"secret", key=key, key_id="k1", purpose="audit")
    tampered = envelope.to_dict()
    tampered["ciphertext"] = tampered["ciphertext"][:-2] + "AA"
    with pytest.raises(ValueError):
        crypto.decrypt_bytes(tampered, keys={"k1": key}, purpose="audit")


def test_key_rotation_reads_old_and_writes_new() -> None:
    old_key, new_key = crypto.random_key(), crypto.random_key()
    old = crypto.KeyRing(active_key_id="old", keys={"old": old_key})
    stored = old.encrypt(b"persistent record", purpose="memory")
    rotated = crypto.KeyRing(active_key_id="new", keys={"old": old_key, "new": new_key})
    assert rotated.decrypt(stored, purpose="memory") == b"persistent record"
    assert rotated.encrypt(b"new record", purpose="memory").key_id == "new"


def test_hmac_verification_is_constant_time_api() -> None:
    key = crypto.random_key()
    signature = crypto.sign_bytes(b"agent-message", key=key)
    assert crypto.verify_signature(b"agent-message", signature, key=key)
    assert not crypto.verify_signature(b"modified", signature, key=key)


def test_wrong_key_and_wrong_purpose_fail() -> None:
    key = crypto.random_key()
    envelope = crypto.encrypt_bytes(b"secret", key=key, key_id="k1", purpose="memory")
    with pytest.raises(ValueError):
        crypto.decrypt_bytes(envelope, keys={"k1": crypto.random_key()}, purpose="memory")
    with pytest.raises(ValueError):
        crypto.decrypt_bytes(envelope, keys={"k1": key}, purpose="audit")
