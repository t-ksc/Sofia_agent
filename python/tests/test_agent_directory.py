import pytest

from sofia_runtime.agent_directory import SQLiteAgentDirectory


@pytest.mark.asyncio
async def test_agent_identity_lifecycle_is_owner_scoped_and_persistent(tmp_path):
    path = str(tmp_path / "agents.sqlite3")
    directory = SQLiteAgentDirectory(path)
    registered = await directory.register(
        owner_principal_id="owner-a", agent_id="agent-1", role="researcher",
    )
    assert registered["status"] == "active"
    assert await directory.is_active(owner_principal_id="owner-a", agent_id="agent-1")
    assert not await directory.is_active(owner_principal_id="owner-b", agent_id="agent-1")

    assert await directory.set_status(
        owner_principal_id="owner-a", agent_id="agent-1", status="paused",
    )
    assert not await directory.is_active(owner_principal_id="owner-a", agent_id="agent-1")

    reopened = SQLiteAgentDirectory(path)
    assert (await reopened.get(
        owner_principal_id="owner-a", agent_id="agent-1",
    ))["status"] == "paused"
    assert await reopened.set_status(
        owner_principal_id="owner-a", agent_id="agent-1", status="active",
    )
    assert await reopened.set_status(
        owner_principal_id="owner-a", agent_id="agent-1", status="revoked",
    )
    assert not await reopened.set_status(
        owner_principal_id="owner-a", agent_id="agent-1", status="active",
    )


@pytest.mark.asyncio
async def test_agent_directory_rejects_duplicate_and_invalid_identity(tmp_path):
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    await directory.register(owner_principal_id="owner", agent_id="agent", role="worker")
    with pytest.raises(Exception):
        await directory.register(owner_principal_id="owner", agent_id="agent", role="worker")
    with pytest.raises(ValueError):
        await directory.register(owner_principal_id="owner", agent_id=" ", role="worker")


@pytest.mark.asyncio
async def test_agent_directory_lists_only_authenticated_owner(tmp_path):
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    await directory.register(owner_principal_id="owner-a", agent_id="a1", role="builder")
    await directory.register(owner_principal_id="owner-b", agent_id="b1", role="analyst")
    assert [item["agent_id"] for item in await directory.list(owner_principal_id="owner-a")] == ["a1"]


@pytest.mark.asyncio
async def test_register_many_persists_hierarchy_atomically(tmp_path):
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    members = await directory.register_many(
        owner_principal_id="owner",
        agents=[
            {"agent_id": "lead", "role": "Coordinator", "team_id": "team-1", "parent_agent_id": None},
            {"agent_id": "worker", "role": "Builder", "team_id": "team-1", "parent_agent_id": "lead"},
        ],
    )
    assert len(members) == 2
    assert (await directory.get(
        owner_principal_id="owner", agent_id="worker",
    ))["parent_agent_id"] == "lead"

    with pytest.raises(Exception):
        await directory.register_many(
            owner_principal_id="owner",
            agents=[
                {"agent_id": "new-one", "role": "Worker", "team_id": "team-2", "parent_agent_id": None},
                {"agent_id": "lead", "role": "Duplicate", "team_id": "team-2", "parent_agent_id": None},
            ],
        )
    assert await directory.get(owner_principal_id="owner", agent_id="new-one") is None


@pytest.mark.asyncio
async def test_pausing_team_leader_pauses_descendants_without_auto_resuming(tmp_path):
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    await directory.register_many(
        owner_principal_id="owner",
        agents=[
            {"agent_id": "lead", "role": "Lead", "team_id": "team", "parent_agent_id": None},
            {"agent_id": "child", "role": "Worker", "team_id": "team", "parent_agent_id": "lead"},
            {"agent_id": "grandchild", "role": "Worker", "team_id": "team", "parent_agent_id": "child"},
        ],
    )
    assert await directory.set_status(
        owner_principal_id="owner", agent_id="lead", status="paused",
    )
    assert not await directory.is_active(owner_principal_id="owner", agent_id="child")
    assert not await directory.is_active(owner_principal_id="owner", agent_id="grandchild")
    assert await directory.set_status(
        owner_principal_id="owner", agent_id="lead", status="active",
    )
    assert await directory.is_active(owner_principal_id="owner", agent_id="lead")
    assert not await directory.is_active(owner_principal_id="owner", agent_id="child")
