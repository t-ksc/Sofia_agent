import base64
import json
import sqlite3

import pytest

from sofia_runtime import events as events_module
from sofia_runtime import jobs as jobs_module
from sofia_runtime.events import SQLiteRunEventStore
from sofia_runtime.jobs import SQLiteJobStore


def _test_seal(value, *, keyring, purpose):
    encoded = base64.urlsafe_b64encode(
        json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    ).decode()
    return json.dumps({"algorithm": "CHACHA20-POLY1305", "purpose": purpose, "sealed": encoded})


def _test_open(raw, *, keyring, purpose):
    envelope = json.loads(raw)
    if envelope.get("purpose") != purpose:
        raise ValueError("purpose binding mismatch")
    return json.loads(base64.urlsafe_b64decode(envelope["sealed"]).decode())


def test_encrypted_job_columns_round_trip_and_hide_task_payload_result(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs_module, "encode_json", _test_seal)
    monkeypatch.setattr(jobs_module, "decode_json", _test_open)
    database = str(tmp_path / "jobs.sqlite3")
    store = SQLiteJobStore(database, keyring=object())  # test codec isolates store wiring
    async def scenario():
        job = await store.submit(
            "private task marker", principal_id="owner-1",
            payload={"input": "private payload marker"},
        )
        with sqlite3.connect(database) as db:
            raw = repr(db.execute(
                "SELECT task,payload_json FROM sofia_jobs WHERE id=?", (job["id"],)
            ).fetchone())
        assert "private task marker" not in raw
        assert "private payload marker" not in raw
        assert job["task"] == "private task marker"
        assert job["payload"] == {"input": "private payload marker"}
        assert await store.claim(job["id"], worker_id="worker-1")
        assert await store.finish(
            job["id"], worker_id="worker-1",
            result={"output": "private result marker"},
            error="private error marker",
        )
        finished = await store.get(job["id"])
        assert finished["result"] == {"output": "private result marker"}
        assert finished["error"] == "private error marker"
        with sqlite3.connect(database) as db:
            raw_result, raw_error = db.execute(
                "SELECT result_json,error_json FROM sofia_jobs WHERE id=?", (job["id"],)
            ).fetchone()
        assert "private result marker" not in raw_result
        assert "private error marker" not in raw_error
    import asyncio
    asyncio.run(scenario())


def test_encrypted_job_columns_reject_wrong_purpose_and_missing_keyring(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs_module, "encode_json", _test_seal)
    monkeypatch.setattr(jobs_module, "decode_json", _test_open)
    database = str(tmp_path / "jobs.sqlite3")
    async def scenario():
        store = SQLiteJobStore(database, keyring=object())
        job = await store.submit("private", principal_id="owner")
        with sqlite3.connect(database) as db:
            db.execute(
                "UPDATE sofia_jobs SET task=? WHERE id=?",
                (_test_seal("forged", keyring=None, purpose="wrong-purpose"), job["id"]),
            )
        with pytest.raises(ValueError, match="purpose binding mismatch"):
            await store.get(job["id"])
        with pytest.raises(ValueError, match="configured keyring"):
            await SQLiteJobStore(database).get(job["id"])
    import asyncio
    asyncio.run(scenario())


def test_encrypted_event_columns_round_trip_and_hide_payload(tmp_path, monkeypatch):
    monkeypatch.setattr(events_module, "encode_json", _test_seal)
    monkeypatch.setattr(events_module, "decode_json", _test_open)
    database = str(tmp_path / "events.sqlite3")
    store = SQLiteRunEventStore(database, keyring=object())
    async def scenario():
        await store.append(
            "run-1", principal_id="owner-1",
            event={"state": "completed", "private": "private event marker"},
        )
        with sqlite3.connect(database) as db:
            raw = db.execute("SELECT event_json FROM sofia_run_events").fetchone()[0]
        assert "private event marker" not in raw
        rows = await store.list("run-1", principal_id="owner-1")
        assert rows[0]["event"]["private"] == "private event marker"
        with pytest.raises(ValueError, match="configured keyring"):
            await SQLiteRunEventStore(database).list("run-1", principal_id="owner-1")
    import asyncio
    asyncio.run(scenario())


def test_encrypted_sqlite_codec_rejects_plaintext_when_keyring_is_enabled():
    from sofia_runtime.encrypted_sqlite import decode_json

    with pytest.raises(ValueError, match="Legacy plaintext"):
        decode_json('{"legacy":"private"}', keyring=object(), purpose="jobs:task")


def test_sqlite_keyring_environment_is_validated(monkeypatch):
    from sofia_runtime.app import _sqlite_encryption_keyring

    monkeypatch.delenv("SOFIA_SQLITE_KEYRING", raising=False)
    monkeypatch.delenv("SOFIA_SQLITE_ACTIVE_KEY_ID", raising=False)
    assert _sqlite_encryption_keyring() is None

    monkeypatch.setenv("SOFIA_SQLITE_ACTIVE_KEY_ID", "active")
    with pytest.raises(RuntimeError, match="configured together"):
        _sqlite_encryption_keyring()

    encoded = base64.b64encode(bytes(range(32))).decode("ascii")
    monkeypatch.setenv("SOFIA_SQLITE_KEYRING", json.dumps({"active": encoded}))
    assert _sqlite_encryption_keyring().active_key_id == "active"


@pytest.mark.skipif(__import__("os").name == "nt", reason="POSIX file modes are not portable to Windows")
def test_sqlite_job_database_and_sidecars_have_private_permissions(tmp_path):
    database = tmp_path / "private-state" / "jobs.sqlite3"

    async def scenario():
        store = SQLiteJobStore(str(database))
        await store.submit("permission test", principal_id="owner")
        assert database.parent.stat().st_mode & 0o777 == 0o700
        assert database.stat().st_mode & 0o777 == 0o600
        for suffix in ("-wal", "-shm"):
            sidecar = database.with_name(database.name + suffix)
            if sidecar.exists():
                assert sidecar.stat().st_mode & 0o077 == 0

    import asyncio
    asyncio.run(scenario())


def test_encrypted_job_store_explicitly_rejects_legacy_plaintext_task(tmp_path, monkeypatch):
    database = str(tmp_path / "legacy-jobs.sqlite3")

    async def scenario():
        legacy_store = SQLiteJobStore(database)
        job = await legacy_store.submit("legacy private task", principal_id="owner")
        encrypted_store = SQLiteJobStore(database, keyring=object())
        with pytest.raises(ValueError, match="Legacy plaintext SQLite job task"):
            await encrypted_store.get(job["id"])

    import asyncio
    asyncio.run(scenario())
