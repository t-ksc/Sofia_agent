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
