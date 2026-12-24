import pytest

from sofia_runtime.army import AgentArmy, AgentSpec, AgentTask
from sofia_runtime.capabilities import CapabilityGrant, CapabilityPolicy, Effect
from sofia_runtime.agent_directory import SQLiteAgentDirectory
from sofia_runtime.scheduler import AgentCandidate, AgentScheduler


class FakeStore:
    def __init__(self):
        self.records = []

    async def list(self, *, principal_id, limit=100):
        return [item for item in self.records if item.get("principal_id") == principal_id][:limit]

    async def submit_many(self, jobs):
        records = []
        for item in jobs:
            record = {"id": f"job-{len(self.records) + 1}", "task": item["task"],
                      "status": "queued",
                      "principal_id": item.get("principal_id"),
                      "execution_principal_id": item.get("execution_principal_id"),
                      "capability_scope": item.get("capability_scope", "default"),
                      "task_key": item.get("task_key"),
                      "depends_on": item.get("depends_on") or [],
                      "payload": item.get("payload") or {}}
            records.append(record)
        self.records.extend(records)
        return records


@pytest.mark.asyncio
async def test_team_delegates_only_parent_authority_and_queues_jobs():
    store = FakeStore()
    parent = CapabilityPolicy((CapabilityGrant(
        principal_id="owner", capability="files.read",
        scopes=frozenset({"project-a"}), effects=frozenset({Effect.READ}),
    ),))
    army = AgentArmy(store, max_agents=3, max_tasks_per_team=5)
    result = await army.create_team(
        owner_principal_id="owner",
        parent_policy=parent,
        agents=(AgentSpec("researcher", "Research", (
            CapabilityGrant("researcher", "files.read",
                            frozenset({"project-a"}), frozenset({Effect.READ})),
        )),),
        tasks=(AgentTask("researcher", "Inspect project files", capability_scope="project-a"),),
    )
    assert len(result.job_ids) == 1
    assert store.records[0]["principal_id"] == "owner"
    assert store.records[0]["execution_principal_id"] == "researcher"
    assert store.records[0]["capability_scope"] == "project-a"
    assert store.records[0]["payload"]["team_id"] == result.team_id
    assert result.capability_policy.authorize(
        principal_id="researcher", capability="files.read",
        scope="project-a", effect=Effect.READ,
    ).decision.value == "allow"


@pytest.mark.asyncio
async def test_team_rejects_privilege_escalation_before_queueing():
    store = FakeStore()
    parent = CapabilityPolicy((CapabilityGrant(
        "owner", "files.read", frozenset({"project-a"}),
        frozenset({Effect.READ}),
    ),))
    army = AgentArmy(store)
    with pytest.raises(PermissionError):
        await army.create_team(
            owner_principal_id="owner", parent_policy=parent,
            agents=(AgentSpec("worker", "Worker", (
                CapabilityGrant("worker", "shell.exec",
                                frozenset({"*"}), frozenset({Effect.WRITE})),
            )),),
            tasks=(AgentTask("worker", "Run arbitrary command"),),
        )
    assert store.records == []


@pytest.mark.asyncio
async def test_team_rejects_unknown_agent_and_enforces_limits():
    store = FakeStore()
    army = AgentArmy(store, max_agents=1)
    parent = CapabilityPolicy()
    with pytest.raises(ValueError):
        await army.create_team(
            owner_principal_id="owner", parent_policy=parent,
            agents=(AgentSpec("worker", "Worker"),),
            tasks=(AgentTask("missing", "Do work"),),
        )
    with pytest.raises(ValueError):
        await army.create_team(
            owner_principal_id="owner", parent_policy=parent,
            agents=(AgentSpec("one", "One"), AgentSpec("two", "Two")),
            tasks=(AgentTask("one", "Do work"),),
        )
    assert store.records == []


@pytest.mark.asyncio
async def test_team_hierarchy_persists_atomically_and_reports_agent_progress(tmp_path):
    store = FakeStore()
    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    army = AgentArmy(store, agent_directory=directory)
    result = await army.create_team(
        owner_principal_id="owner",
        parent_policy=CapabilityPolicy(),
        agents=(
            AgentSpec("lead", "Coordinator"),
            AgentSpec("research", "Researcher", parent_agent_id="lead"),
            AgentSpec("builder", "Builder", parent_agent_id="lead"),
        ),
        tasks=(
            AgentTask("research", "Research task"),
            AgentTask("builder", "Build task"),
        ),
    )
    members = await directory.list_team(owner_principal_id="owner", team_id=result.team_id)
    assert {item["agent_id"] for item in members} == {"lead", "research", "builder"}
    assert next(item for item in members if item["agent_id"] == "research")["parent_agent_id"] == "lead"
    status = await army.get_team_status(owner_principal_id="owner", team_id=result.team_id)
    assert status["status"] == "running"
    assert status["progress"]["total"] == 2
    assert {item["agent_id"] for item in status["agents"]} == {"research", "builder"}


@pytest.mark.asyncio
async def test_team_rejects_multiple_roots_and_hierarchy_cycles():
    army = AgentArmy(FakeStore())
    with pytest.raises(ValueError):
        await army.create_team(
            owner_principal_id="owner", parent_policy=CapabilityPolicy(),
            agents=(AgentSpec("one", "One"), AgentSpec("two", "Two")),
            tasks=(AgentTask("one", "Work"),),
        )
    with pytest.raises(ValueError):
        await army.create_team(
            owner_principal_id="owner", parent_policy=CapabilityPolicy(),
            agents=(
                AgentSpec("one", "One", parent_agent_id="two"),
                AgentSpec("two", "Two", parent_agent_id="one"),
            ),
            tasks=(AgentTask("one", "Work"),),
        )


@pytest.mark.asyncio
async def test_child_agent_cannot_receive_capability_not_delegated_by_parent():
    store = FakeStore()
    owner_policy = CapabilityPolicy((CapabilityGrant(
        "owner", "repo.read", frozenset({"repo-a"}), frozenset({Effect.READ}),
    ),))
    with pytest.raises(PermissionError):
        await AgentArmy(store).create_team(
            owner_principal_id="owner",
            parent_policy=owner_policy,
            agents=(
                AgentSpec("lead", "Coordinator"),
                AgentSpec("child", "Researcher", (
                    CapabilityGrant("child", "repo.read", frozenset({"repo-a"}),
                                    frozenset({Effect.READ})),
                ), parent_agent_id="lead"),
            ),
            tasks=(AgentTask("child", "Read repository"),),
        )
    assert store.records == []


@pytest.mark.asyncio
async def test_child_agent_receives_only_capabilities_granted_to_parent():
    store = FakeStore()
    owner_policy = CapabilityPolicy((CapabilityGrant(
        "owner", "repo.read", frozenset({"repo-a"}), frozenset({Effect.READ}),
    ),))
    result = await AgentArmy(store).create_team(
        owner_principal_id="owner",
        parent_policy=owner_policy,
        agents=(
            AgentSpec("lead", "Coordinator", (
                CapabilityGrant("lead", "repo.read", frozenset({"repo-a"}),
                                frozenset({Effect.READ})),
            )),
            AgentSpec("child", "Researcher", (
                CapabilityGrant("child", "repo.read", frozenset({"repo-a"}),
                                frozenset({Effect.READ})),
            ), parent_agent_id="lead"),
        ),
        tasks=(AgentTask("child", "Read repository"),),
    )
    assert result.delegated_policies["child"].authorize(
        principal_id="child", capability="repo.read",
        scope="repo-a", effect=Effect.READ,
    ).decision.value == "allow"

@pytest.mark.asyncio
async def test_failed_enqueue_rolls_back_registered_team_members(tmp_path):
    class FailingStore(FakeStore):
        async def submit_many(self, jobs):
            raise RuntimeError("queue unavailable")

    directory = SQLiteAgentDirectory(str(tmp_path / "agents.sqlite3"))
    army = AgentArmy(FailingStore(), agent_directory=directory)
    with pytest.raises(RuntimeError, match="queue unavailable"):
        await army.create_team(
            owner_principal_id="owner",
            parent_policy=CapabilityPolicy(),
            agents=(
                AgentSpec("lead", "Coordinator"),
                AgentSpec("worker", "Builder", parent_agent_id="lead"),
            ),
            tasks=(AgentTask("worker", "Build feature"),),
        )
    # The generated team ID is not returned on failure; verify no team records
    # remain for this owner after compensation.
    assert await directory.list(owner_principal_id="owner") == []


@pytest.mark.asyncio
async def test_team_validates_dependency_graph_and_persists_task_keys():
    store = FakeStore()
    army = AgentArmy(store)
    result = await army.create_team(
        owner_principal_id="owner", parent_policy=CapabilityPolicy(),
        agents=(AgentSpec("lead", "Coordinator"), AgentSpec("builder", "Builder", parent_agent_id="lead")),
        tasks=(
            AgentTask("lead", "Research", task_key="research"),
            AgentTask("builder", "Build", task_key="build", depends_on=("research",)),
        ),
    )
    assert store.records[1]["task_key"] == "build"
    assert store.records[1]["depends_on"] == ["research"]
    assert result.job_ids

    with pytest.raises(ValueError, match="cycle"):
        await army.create_team(
            owner_principal_id="owner", parent_policy=CapabilityPolicy(),
            agents=(AgentSpec("lead", "Coordinator"),),
            tasks=(
                AgentTask("lead", "A", task_key="a", depends_on=("b",)),
                AgentTask("lead", "B", task_key="b", depends_on=("a",)),
            ),
        )



@pytest.mark.asyncio
async def test_army_schedules_unassigned_task_to_role_and_capability_match():
    store = FakeStore()
    grant_lead = CapabilityGrant(
        "lead", "files.read", frozenset({"repo-a"}), frozenset({Effect.READ}),
    )
    grant_research = CapabilityGrant(
        "researcher", "files.read", frozenset({"repo-a"}), frozenset({Effect.READ}),
    )
    parent = CapabilityPolicy((
        CapabilityGrant("owner", "files.read", frozenset({"repo-a"}), frozenset({Effect.READ})),
    ))
    result = await AgentArmy(store).create_team(
        owner_principal_id="owner",
        parent_policy=parent,
        agents=(
            AgentSpec("lead", "Coordinator", (grant_lead,)),
            AgentSpec("researcher", "Researcher", (grant_research,), parent_agent_id="lead"),
        ),
        tasks=(AgentTask(
            "", "Research repository", capability_scope="repo-a",
            required_capabilities=("files.read",), required_effects=(Effect.READ,),
            preferred_role="Researcher",
        ),),
    )
    assert store.records[0]["execution_principal_id"] == "researcher"
    assert result.job_ids == ("job-1",)


@pytest.mark.asyncio
async def test_army_scheduler_balances_unassigned_tasks_and_keeps_explicit_assignments():
    store = FakeStore()
    parent = CapabilityPolicy()
    result = await AgentArmy(store).create_team(
        owner_principal_id="owner", parent_policy=parent,
        agents=(
            AgentSpec("lead", "Coordinator"),
            AgentSpec("worker", "Builder", parent_agent_id="lead"),
        ),
        tasks=(
            AgentTask("", "First automatic task"),
            AgentTask("", "Second automatic task"),
            AgentTask("lead", "Explicitly assigned task"),
        ),
    )
    assignments = [item["execution_principal_id"] for item in store.records]
    assert assignments[0] == "lead"
    assert assignments[1] == "worker"
    assert assignments[2] == "lead"
    assert len(result.job_ids) == 3


@pytest.mark.asyncio
async def test_army_scheduler_rejects_task_when_no_agent_has_required_capability():
    store = FakeStore()
    parent = CapabilityPolicy()
    with pytest.raises(LookupError, match="no eligible agent"):
        await AgentArmy(store).create_team(
            owner_principal_id="owner", parent_policy=parent,
            agents=(AgentSpec("lead", "Coordinator"),),
            tasks=(AgentTask(
                "", "Deploy", required_capabilities=("deploy.production",),
            ),),
        )
    assert store.records == []


@pytest.mark.asyncio
async def test_agent_task_persists_priority_and_resource_requirements():
    store = FakeStore()
    result = await AgentArmy(store).create_team(
        owner_principal_id="owner", parent_policy=CapabilityPolicy(),
        agents=(AgentSpec("lead", "Coordinator"), AgentSpec("gpu-worker", "GPU worker", parent_agent_id="lead", labels=("gpu", "cuda"))),
        tasks=(AgentTask("gpu-worker", "Run model inference", priority=80,
                         required_labels=("gpu", "cuda")),),
    )
    assert result.job_ids
    assert store.records[0]["priority"] == 80
    assert store.records[0]["required_labels"] == ("gpu", "cuda")



@pytest.mark.asyncio
async def test_scheduler_respects_agent_labels_and_validates_explicit_agent_capabilities():
    store = FakeStore()
    policy = CapabilityPolicy((
        CapabilityGrant("owner", "code.write", frozenset({"repo-a"}), frozenset({Effect.WRITE})),
    ))
    result = await AgentArmy(store).create_team(
        owner_principal_id="owner",
        parent_policy=policy,
        agents=(
            AgentSpec(
                "lead", "Coordinator",
                (CapabilityGrant("lead", "code.write",
                                 frozenset({"repo-a"}), frozenset({Effect.WRITE})),),
                labels=("general",),
            ),
            AgentSpec(
                "python-worker", "Developer",
                (CapabilityGrant("python-worker", "code.write",
                                 frozenset({"repo-a"}), frozenset({Effect.WRITE})),),
                parent_agent_id="lead",
                labels=("python", "coding"),
            ),
        ),
        tasks=(AgentTask(
            "", "Implement Python module", capability_scope="repo-a",
            required_capabilities=("code.write",),
            required_effects=(Effect.WRITE,),
            required_labels=("python",),
        ),),
    )
    assert store.records[0]["execution_principal_id"] == "python-worker"
    assert result.job_ids == ("job-1",)


@pytest.mark.asyncio
async def test_scheduler_rejects_explicit_agent_missing_required_capability():
    store = FakeStore()
    with pytest.raises(LookupError, match="no eligible agent"):
        await AgentArmy(store).create_team(
            owner_principal_id="owner",
            parent_policy=CapabilityPolicy(),
            agents=(AgentSpec("lead", "Coordinator"),),
            tasks=(AgentTask(
                "lead", "Deploy", required_capabilities=("deploy.production",),
            ),),
        )
    assert store.records == []



def test_scheduler_excludes_stale_inactive_and_overloaded_candidates():
    scheduler = AgentScheduler(stale_after_seconds=30)
    candidates = (
        AgentCandidate("stale", "Developer", heartbeat_age_seconds=90),
        AgentCandidate("paused", "Developer", active=False),
        AgentCandidate("busy", "Developer"),
        AgentCandidate("ready", "Developer", heartbeat_age_seconds=5),
    )
    selected = scheduler.select(
        candidates=candidates,
        policies={},
        loads={"busy": 4},
        scope="default",
        max_agent_load=4,
    )
    assert selected.agent_id == "ready"



@pytest.mark.asyncio
async def test_team_status_exposes_ready_and_dependency_waiting_tasks(tmp_path):
    from sofia_runtime.jobs import SQLiteJobStore

    store = SQLiteJobStore(str(tmp_path / "jobs.sqlite3"))
    army = AgentArmy(store)
    result = await army.create_team(
        owner_principal_id="owner",
        parent_policy=CapabilityPolicy(),
        agents=(
            AgentSpec("lead", "Coordinator"),
            AgentSpec("worker", "Builder", parent_agent_id="lead"),
        ),
        tasks=(
            AgentTask("lead", "Plan", task_key="plan"),
            AgentTask("worker", "Implement", task_key="implement", depends_on=("plan",)),
            AgentTask("worker", "Review", task_key="review", depends_on=("implement",)),
        ),
    )
    status = await army.get_team_status(
        owner_principal_id="owner", team_id=result.team_id,
    )
    assert status["orchestration"]["ready_queued"] == 1
    assert status["orchestration"]["waiting_dependencies"] == 2
    assert status["orchestration"]["failed_dependencies"] == 0
    assert len(status["orchestration"]["dependency_details"]) == 2
