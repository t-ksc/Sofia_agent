import asyncio

from sofia_runtime.events import SQLiteRunEventStore


def test_run_events_are_persistent_bounded_and_owner_scoped(tmp_path):
    async def scenario():
        path = str(tmp_path / "events.sqlite3")
        store = SQLiteRunEventStore(path, max_events_per_run=2)
        first = await store.append("run-1", principal_id="owner-a", event={"state": "planning"})
        await store.append("run-1", principal_id="owner-a", event={"state": "executing"})
        last = await store.append("run-1", principal_id="owner-a", event={"state": "completed"})
        assert last > first
        rows = await store.list("run-1", principal_id="owner-a", after=0, limit=20)
        assert [row["event"]["state"] for row in rows] == ["executing", "completed"]
        assert await store.list("run-1", principal_id="owner-b") == []
        reopened = SQLiteRunEventStore(path, max_events_per_run=2)
        assert len(await reopened.list("run-1", principal_id="owner-a")) == 2
    asyncio.run(scenario())


def test_run_events_redact_credentials_and_bound_payloads(tmp_path):
    async def scenario():
        store = SQLiteRunEventStore(str(tmp_path / "events.sqlite3"))
        await store.append(
            "run-2",
            principal_id="owner",
            event={
                "state": "executing",
                "api_key": "top-secret",
                "nested": {
                    "authorization": "Bearer secret",
                    "Set-Cookie": "session=secret",
                    "client-secret": "another-secret",
                },
            },
        )
        event = (await store.list("run-2", principal_id="owner"))[0]["event"]
        assert event["api_key"] == "[REDACTED]"
        assert event["nested"]["authorization"] == "[REDACTED]"
        assert event["nested"]["Set-Cookie"] == "[REDACTED]"
        assert event["nested"]["client-secret"] == "[REDACTED]"
    asyncio.run(scenario())


def test_event_store_rejects_invalid_owner_or_cursor(tmp_path):
    async def scenario():
        store = SQLiteRunEventStore(str(tmp_path / "events.sqlite3"))
        for run_id, owner in [("", "owner"), ("run", "")]:
            try:
                await store.append(run_id, principal_id=owner, event={})
            except ValueError:
                pass
            else:
                raise AssertionError("missing run identity must fail")
        for cursor, limit in [(-1, 10), (0, 0)]:
            try:
                await store.list("run", principal_id="owner", after=cursor, limit=limit)
            except ValueError:
                pass
            else:
                raise AssertionError("invalid cursor or limit must fail")
    asyncio.run(scenario())


def test_opening_another_event_store_does_not_interrupt_a_live_checkpoint(tmp_path):
    async def scenario():
        path = str(tmp_path / "events.sqlite3")
        store = SQLiteRunEventStore(path)
        await store.append(
            "run-checkpoint",
            principal_id="owner-a",
            event={"type": "brain.state", "run_id": "run-checkpoint", "state": "executing", "step": 2},
        )
        checkpoint = await store.get_checkpoint("run-checkpoint", principal_id="owner-a")
        assert checkpoint is not None
        assert checkpoint["state"] == "executing"
        assert checkpoint["status"] == "running"
        assert checkpoint["resumable"] is False
        assert await store.get_checkpoint("run-checkpoint", principal_id="owner-b") is None

        # A second API/store instance is not evidence that the original worker died.
        reopened = SQLiteRunEventStore(path)
        still_running = await reopened.get_checkpoint("run-checkpoint", principal_id="owner-a")
        assert still_running is not None
        assert still_running["status"] == "running"
        assert still_running["resumable"] is False

        await reopened.append(
            "run-checkpoint",
            principal_id="owner-a",
            event={"type": "brain.state", "run_id": "run-checkpoint", "state": "completed"},
        )
        completed = await reopened.get_checkpoint("run-checkpoint", principal_id="owner-a")
        assert completed is not None
        assert completed["status"] == "completed"

    asyncio.run(scenario())


def test_checkpoint_is_not_created_from_non_brain_events(tmp_path):
    async def scenario():
        store = SQLiteRunEventStore(str(tmp_path / "events.sqlite3"))
        await store.append("run-plain", principal_id="owner", event={"type": "custom", "state": "executing"})
        assert await store.get_checkpoint("run-plain", principal_id="owner") is None

    asyncio.run(scenario())
