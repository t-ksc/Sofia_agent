import asyncio
import time

import pytest

from sofia_runtime.approvals import SQLiteApprovalStore
from sofia_runtime.security import ToolEffect


def test_approval_is_bound_to_owner_and_consumed_once(tmp_path):
    store = SQLiteApprovalStore(str(tmp_path / "approvals.sqlite3"), ttl_seconds=2, poll_interval=0.01)

    async def scenario():
        pending = asyncio.create_task(store.request(
            principal_id="owner", tool="workspace.write_file",
            input_hash="a" * 64, input_preview={"path": "src/main.py", "content": "safe"},
            effects=(ToolEffect.WRITE,),
        ))
        deadline = time.monotonic() + 1
        requests = []
        while time.monotonic() < deadline and not requests:
            requests = await store.list_pending("owner")
            await asyncio.sleep(0.01)
        assert len(requests) == 1
        assert requests[0]["input"] == {"content": "safe", "path": "src/main.py"}
        request_id = requests[0]["id"]
        assert await store.decide(request_id, "other-owner", input_hash="a" * 64, approve=True) is False
        assert await store.decide(request_id, "owner", input_hash="b" * 64, approve=True) is False
        assert await store.decide(request_id, "owner", input_hash="a" * 64, approve=True) is True
        assert await pending is True
        assert await store.decide(request_id, "owner", input_hash="a" * 64, approve=True) is False
        assert await store.list_pending("owner") == []

    asyncio.run(scenario())


def test_approval_expires_without_implicit_approval(tmp_path):
    store = SQLiteApprovalStore(str(tmp_path / "approvals.sqlite3"), ttl_seconds=0.03, poll_interval=0.01)
    result = asyncio.run(store.request(
        principal_id="owner", tool="workspace.write_file",
        input_hash="b" * 64, input_preview={"path": "x"},
        effects=(ToolEffect.WRITE,),
    ))
    assert result is False


def test_approval_requires_principal(tmp_path):
    store = SQLiteApprovalStore(str(tmp_path / "approvals.sqlite3"))
    assert asyncio.run(store.request(
        principal_id=None, tool="workspace.write_file",
        input_hash="c" * 64, input_preview={},
        effects=(ToolEffect.WRITE,),
    )) is False


def test_approval_rejects_malformed_action_hash(tmp_path):
    store = SQLiteApprovalStore(str(tmp_path / "approvals.sqlite3"))
    with pytest.raises(ValueError, match="64-character SHA-256"):
        asyncio.run(store.request(
            principal_id="owner", tool="workspace.write_file",
            input_hash="not-a-hash", input_preview={},
            effects=(ToolEffect.WRITE,),
        ))
    assert asyncio.run(store.decide(
        "unknown", "owner", input_hash="malformed", approve=True,
    )) is False
