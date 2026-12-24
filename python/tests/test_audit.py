import asyncio
import sqlite3

import pytest

from sofia_runtime.audit import SQLiteHMACAuditSink


def test_audit_sink_persists_and_verifies_hmac_chain(tmp_path):
    path = str(tmp_path / "audit.sqlite3")
    sink = SQLiteHMACAuditSink(path, "a" * 40)
    asyncio.run(sink.record({"event": "tool.completed", "tool": "workspace.read_file"}))
    asyncio.run(sink.record({"event": "tool.denied", "principal_id": "owner"}))
    assert sink.verify() is True
    reopened = SQLiteHMACAuditSink(path, "a" * 40)
    assert reopened.verify() is True
    assert SQLiteHMACAuditSink(path, "b" * 40).verify() is False


def test_audit_sink_detects_record_tampering(tmp_path):
    path = str(tmp_path / "audit.sqlite3")
    sink = SQLiteHMACAuditSink(path, "a" * 40)
    asyncio.run(sink.record({"event": "tool.completed"}))
    with sqlite3.connect(path) as db:
        db.execute("UPDATE sofia_security_audit SET event_json='{}' WHERE sequence=1")
    assert sink.verify() is False


def test_audit_sink_requires_strong_secret(tmp_path):
    with pytest.raises(ValueError):
        SQLiteHMACAuditSink(str(tmp_path / "audit.sqlite3"), "short")
