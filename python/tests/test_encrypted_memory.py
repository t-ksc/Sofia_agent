from __future__ import annotations

import asyncio

import pytest

from sofia_runtime import crypto
from sofia_runtime.encrypted_memory import EncryptedFileUserMemoryStore
from sofia_runtime.memory import FileUserMemoryStore, create_user_memory_entry


def test_encrypted_memory_store_is_drop_in_and_owner_scoped(tmp_path) -> None:
    try:
        crypto._require_native()
    except RuntimeError:
        pytest.skip("Rust extension not built")

    async def scenario():
        ring = crypto.KeyRing(active_key_id="k1", keys={"k1": crypto.random_key()})
        store = EncryptedFileUserMemoryStore(tmp_path, keyring=ring)
        entry = create_user_memory_entry("fact", "private Sofia memory")
        await store.save("owner-a", entry)
        assert (await store.list("owner-a"))[0].content == "private Sofia memory"
        assert await store.list("owner-b") == []
        assert await store.find("owner-a", "Sofia")
        assert list((tmp_path / ".encrypted-memory").rglob("*.json"))
        assert not list(tmp_path.glob("*.json"))
        assert await store.delete("owner-a", entry.id)
        assert await store.list("owner-a") == []
        await store.save("owner-a", entry)
        await store.clear("owner-a")
        assert await store.list("owner-a") == []
    asyncio.run(scenario())


def test_encrypted_memory_store_requires_explicit_legacy_migration(tmp_path) -> None:
    try:
        crypto._require_native()
    except RuntimeError:
        pytest.skip("Rust extension not built")

    async def scenario():
        legacy = FileUserMemoryStore(tmp_path)
        await legacy.save("owner", create_user_memory_entry("fact", "old plaintext"))
        ring = crypto.KeyRing(active_key_id="k1", keys={"k1": crypto.random_key()})
        encrypted = EncryptedFileUserMemoryStore(tmp_path, keyring=ring)
        with pytest.raises(RuntimeError, match="migrate it"):
            await encrypted.list("owner")
    asyncio.run(scenario())
