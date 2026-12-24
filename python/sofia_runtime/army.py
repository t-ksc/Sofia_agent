"""Bounded multi-agent task orchestration built on Sofia's durable job store."""
from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass
from typing import Any, Iterable

from .capabilities import CapabilityGrant, CapabilityPolicy, Effect
from .scheduler import AgentCandidate, AgentScheduler
from .jobs import SQLiteJobStore
from .agent_directory import SQLiteAgentDirectory


@dataclass(frozen=True, slots=True)
class AgentSpec:
    agent_id: str
    role: str
    capabilities: tuple[CapabilityGrant, ...] = ()
    parent_agent_id: str | None = None
    labels: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class AgentTask:
    agent_id: str
    task: str
    payload: dict[str, Any] | None = None
    capability_scope: str = "default"
    task_key: str | None = None
    depends_on: tuple[str, ...] = ()
    retry_safe: bool = False
    max_attempts: int = 1
    timeout_seconds: float | None = None
    required_capabilities: tuple[str, ...] = ()
    required_effects: tuple[Effect, ...] = ()
    preferred_role: str | None = None
    max_agent_load: int = 64
    priority: int = 0
    required_labels: tuple[str, ...] = ()
    resource_requirements: dict[str, int] | None = None


@dataclass(frozen=True, slots=True)
class ArmySubmission:
    team_id: str
    job_ids: tuple[str, ...]
    delegated_policies: dict[str, CapabilityPolicy]
    capability_policy: CapabilityPolicy


class AgentArmy:
    """Create teams and enqueue work without creating a second execution runtime.

    DurableWorker remains the executor. The returned aggregate policy is injected
    into the existing Tool Gateway so each worker principal is checked against
    only its own delegated grants.
    """

    def __init__(
        self,
        store: SQLiteJobStore,
        *,
        max_agents: int = 32,
        max_tasks_per_team: int = 256,
        max_concurrent_workers: int = 8,
        agent_directory: SQLiteAgentDirectory | None = None,
        scheduler: AgentScheduler | None = None,
    ) -> None:
        if min(max_agents, max_tasks_per_team, max_concurrent_workers) < 1:
            raise ValueError("army limits must be positive")
        self.store = store
        self.agent_directory = agent_directory
        self.scheduler = scheduler or AgentScheduler()
        self.max_agents = max_agents
        self.max_tasks_per_team = max_tasks_per_team
        self.max_concurrent_workers = max_concurrent_workers
        self._semaphore = asyncio.Semaphore(max_concurrent_workers)

    async def create_team(
        self,
        *,
        owner_principal_id: str,
        parent_policy: CapabilityPolicy,
        agents: Iterable[AgentSpec],
        tasks: Iterable[AgentTask],
    ) -> ArmySubmission:
        owner = owner_principal_id.strip()
        if not owner:
            raise ValueError("owner_principal_id is required")
        agent_list, task_list = tuple(agents), tuple(tasks)
        if not agent_list or len(agent_list) > self.max_agents:
            raise ValueError("agent count is outside configured team limits")
        if not task_list or len(task_list) > self.max_tasks_per_team:
            raise ValueError("task count is outside configured team limits")

        by_id: dict[str, AgentSpec] = {}
        delegated: dict[str, CapabilityPolicy] = {}
        for agent in agent_list:
            if not agent.agent_id.strip() or not agent.role.strip():
                raise ValueError("each agent needs an ID and role")
            if not isinstance(agent.labels, tuple) or len(agent.labels) > 32 or any(
                not isinstance(label, str) or not label.strip() or len(label) > 64
                for label in agent.labels
            ):
                raise ValueError("agent labels must be a tuple of up to 32 non-empty labels")
            if any(not label.strip() for label in agent.labels):
                raise ValueError("agent labels must not be empty")
            if agent.agent_id == owner or agent.agent_id in by_id:
                raise ValueError("agent IDs must be unique and distinct from the owner")
            by_id[agent.agent_id] = agent

        roots = [agent.agent_id for agent in agent_list if agent.parent_agent_id is None]
        if len(roots) != 1:
            raise ValueError("each team must have exactly one root team leader")
        for agent in agent_list:
            if agent.parent_agent_id is not None and agent.parent_agent_id not in by_id:
                raise ValueError(f"unknown parent agent: {agent.parent_agent_id}")
            if agent.parent_agent_id == agent.agent_id:
                raise ValueError("an agent cannot be its own parent")
            visited: set[str] = set()
            current: AgentSpec | None = agent
            while current is not None and current.parent_agent_id is not None:
                if current.agent_id in visited:
                    raise ValueError("agent hierarchy contains a cycle")
                visited.add(current.agent_id)
                current = by_id.get(current.parent_agent_id)
            if current is None or current.agent_id != roots[0]:
                raise ValueError("every agent must descend from the team leader")


        pending = list(agent_list)
        while pending:
            progressed = False
            for agent in tuple(pending):
                if agent.parent_agent_id is None:
                    source_policy, source_principal = parent_policy, owner
                elif agent.parent_agent_id in delegated:
                    source_policy = delegated[agent.parent_agent_id]
                    source_principal = agent.parent_agent_id
                else:
                    continue
                delegated[agent.agent_id] = source_policy.delegate(
                    parent_principal_id=source_principal,
                    child_principal_id=agent.agent_id,
                    requested=agent.capabilities,
                )
                pending.remove(agent)
                progressed = True
            if not progressed:
                raise ValueError("agent hierarchy contains a cycle or unresolved parent")

        task_keys = [task.task_key for task in task_list if task.task_key is not None]
        if len(task_keys) != len(set(task_keys)):
            raise ValueError("task_key values must be unique within a team")
        if any(not isinstance(key, str) or not key.strip() for key in task_keys):
            raise ValueError("task_key must be a non-empty string")
        known_task_keys = set(task_keys)
        dependency_graph: dict[str, tuple[str, ...]] = {}
        for index, task in enumerate(task_list):
            key = task.task_key or f"__task_{index}"
            if task.depends_on and task.task_key is None:
                raise ValueError("tasks with dependencies must define task_key")
            if len(task.depends_on) != len(set(task.depends_on)):
                raise ValueError(f"task {key} contains duplicate dependencies")
            if key in task.depends_on:
                raise ValueError(f"task {key} cannot depend on itself")
            unknown = set(task.depends_on) - known_task_keys
            if unknown:
                raise ValueError(f"task {key} depends on unknown task keys: {sorted(unknown)}")
            dependency_graph[key] = task.depends_on
        visiting: set[str] = set()
        visited: set[str] = set()
        def visit_task(key: str) -> None:
            if key in visiting:
                raise ValueError("task dependency graph contains a cycle")
            if key in visited:
                return
            visiting.add(key)
            for dependency in dependency_graph[key]:
                visit_task(dependency)
            visiting.remove(key)
            visited.add(key)
        for key in dependency_graph:
            visit_task(key)

        for task in task_list:
            if task.agent_id and task.agent_id not in by_id:
                raise ValueError(f"task references unknown agent: {task.agent_id}")
            if any(not capability.strip() for capability in task.required_capabilities):
                raise ValueError("required capability names must not be empty")
            if task.required_effects and not task.required_capabilities:
                raise ValueError("required_effects must be paired with required_capabilities")
            if task.max_agent_load < 1:
                raise ValueError("max_agent_load must be positive")
            if task.preferred_role is not None and not task.preferred_role.strip():
                raise ValueError("preferred_role must not be empty")
            if not task.task.strip():
                raise ValueError("task text must not be empty")
            if not task.capability_scope.strip():
                raise ValueError("task capability_scope must not be empty")
            if not isinstance(task.priority, int) or isinstance(task.priority, bool) or not -100 <= task.priority <= 100:
                raise ValueError("task priority must be an integer between -100 and 100")
            if not isinstance(task.required_labels, tuple) or len(task.required_labels) > 32 or any(
                not isinstance(label, str) or not label.strip() or len(label) > 64
                for label in task.required_labels
            ):
                raise ValueError("required_labels must be a tuple of up to 32 non-empty labels")
            from .resource_pool import ResourceVector
            ResourceVector.from_mapping(task.resource_requirements)
            if task.payload and any(key in task.payload for key in (
                "team_id", "agent_id", "agent_principal_id",
                "agent_role", "owner_principal_id", "capability_scope",
            )):
                raise ValueError("task payload cannot override reserved orchestration fields")

        # Resolve automatic assignments against current durable workload. A task
        # with an explicit agent_id keeps that assignment; an empty ID asks the
        # scheduler to choose only among this team's delegated identities.
        if hasattr(self.store, "active_loads"):
            loads = await self.store.active_loads(principal_id=owner)
        else:
            existing_jobs = await self.store.list(principal_id=owner, limit=500)
            loads: dict[str, int] = {}
            for existing in existing_jobs:
                if existing.get("status") in ("queued", "running"):
                    identity = existing.get("execution_principal_id")
                    if identity:
                        loads[identity] = loads.get(identity, 0) + 1
        resolved_tasks: list[tuple[AgentTask, str]] = []
        candidates = tuple(AgentCandidate(
            agent_id=item.agent_id, role=item.role, labels=frozenset(item.labels),
        ) for item in agent_list)
        for task in task_list:
            eligible_candidates = candidates
            if task.agent_id:
                eligible_candidates = tuple(
                    candidate for candidate in candidates if candidate.agent_id == task.agent_id
                )
            selection = self.scheduler.select(
                candidates=eligible_candidates,
                policies=delegated,
                loads=loads,
                scope=task.capability_scope,
                required_capabilities=task.required_capabilities,
                required_effects=task.required_effects,
                required_labels=task.required_labels,
                preferred_role=task.preferred_role if not task.agent_id else None,
                max_agent_load=task.max_agent_load,
            )
            selected_id = selection.agent_id
            resolved_tasks.append((task, selected_id))
            loads[selected_id] = loads.get(selected_id, 0) + 1

        team_id = str(uuid.uuid4())
        # Persist the complete hierarchy in one transaction before enqueueing.
        if self.agent_directory is not None:
            await self.agent_directory.register_many(
                owner_principal_id=owner,
                agents=[{
                    "agent_id": agent.agent_id,
                    "role": agent.role,
                    "team_id": team_id,
                    "parent_agent_id": agent.parent_agent_id,
                } for agent in agent_list],
            )

        try:
            records = await self.store.submit_many([
                {
                    "task": task.task,
                    # Keep ownership on the durable job for owner-scoped list/cancel.
                    "principal_id": owner,
                    "execution_principal_id": selected_id,
                    "capability_scope": task.capability_scope,
                    "task_key": task.task_key,
                    "depends_on": list(task.depends_on),
                    "retry_safe": task.retry_safe,
                    "max_attempts": task.max_attempts,
                    "timeout_seconds": task.timeout_seconds,
                    "priority": task.priority,
                    "required_labels": task.required_labels,
                    "resource_requirements": task.resource_requirements,
                    "payload": {
                        **(task.payload or {}),
                        "team_id": team_id,
                        "agent_id": selected_id,
                        "agent_role": by_id[selected_id].role,
                        "owner_principal_id": owner,
                    },
                }
                for task, selected_id in resolved_tasks
            ])
        except BaseException:
            # The directory and job queue are separate SQLite stores. Compensate
            # identity registration if enqueueing fails, including cancellation.
            if self.agent_directory is not None:
                await asyncio.shield(self.agent_directory.delete_team(
                    owner_principal_id=owner, team_id=team_id,
                ))
            raise
        job_ids = [record["id"] for record in records]

        aggregate_grants = parent_policy.grants + tuple(
            grant for policy in delegated.values() for grant in policy.grants
        )
        return ArmySubmission(
            team_id=team_id,
            job_ids=tuple(job_ids),
            delegated_policies=delegated,
            capability_policy=CapabilityPolicy(aggregate_grants),
        )


    async def get_team_status(self, *, owner_principal_id: str, team_id: str) -> dict[str, Any]:
        """Aggregate durable job outcomes and per-agent progress for one owner team."""
        owner = owner_principal_id.strip()
        if not owner or not team_id.strip():
            raise ValueError("owner_principal_id and team_id are required")
        if hasattr(self.store, "list_team"):
            team_jobs = await self.store.list_team(principal_id=owner, team_id=team_id)
        else:
            records = await self.store.list(principal_id=owner, limit=500)
            team_jobs = [item for item in records if (item.get("payload") or {}).get("team_id") == team_id]
        counts = {"queued": 0, "running": 0, "completed": 0, "failed": 0, "cancelled": 0}
        by_agent: dict[str, dict[str, Any]] = {}
        for item in team_jobs:
            state = item.get("status")
            if state in counts:
                counts[state] += 1
            payload = item.get("payload") or {}
            agent_id = str(payload.get("agent_id") or item.get("execution_principal_id") or "unknown")
            summary = by_agent.setdefault(agent_id, {
                "agent_id": agent_id, "role": payload.get("agent_role"),
                "total": 0, "queued": 0, "running": 0, "completed": 0,
                "failed": 0, "cancelled": 0, "job_ids": [],
            })
            summary["total"] += 1
            summary["job_ids"].append(item["id"])
            if state in summary:
                summary[state] += 1
        total = len(team_jobs)
        dependency_states: dict[str, dict[str, Any]] = {}
        if hasattr(self.store, "dependency_status") and team_jobs:
            dependency_states = await self.store.dependency_status(
                principal_id=owner,
                job_ids=[item["id"] for item in team_jobs],
            )
        ready_queued = 0
        waiting_dependencies = 0
        failed_dependencies = 0
        dependency_details: list[dict[str, Any]] = []
        for item in team_jobs:
            state = dependency_states.get(item["id"], {
                "total": 0, "completed": 0, "failed": 0, "waiting": 0, "ready": True,
            })
            if item.get("status") == "queued":
                if state["ready"]:
                    ready_queued += 1
                elif state["failed"]:
                    failed_dependencies += 1
                else:
                    waiting_dependencies += 1
            if state["total"]:
                dependency_details.append({
                    "job_id": item["id"],
                    "total": state["total"],
                    "completed": state["completed"],
                    "waiting": state["waiting"],
                    "failed": state["failed"],
                    "ready": state["ready"],
                })
        terminal = counts["completed"] + counts["failed"] + counts["cancelled"]
        return {
            "team_id": team_id,
            "owner_principal_id": owner,
            "status": "not_found" if total == 0 else (
                "running" if counts["running"] or counts["queued"] else
                "completed" if counts["failed"] == 0 and counts["cancelled"] == 0 else
                "completed_with_errors"
            ),
            "progress": {"total": total, "terminal": terminal,
                         "fraction": terminal / total if total else 0.0},
            "counts": counts,
            "orchestration": {
                "ready_queued": ready_queued,
                "waiting_dependencies": waiting_dependencies,
                "failed_dependencies": failed_dependencies,
                "dependency_details": dependency_details,
            },
            "agents": list(by_agent.values()),
        }

    async def run_bounded(self, operations: Iterable[Any]) -> list[Any]:
        """Run already-authorized async operations under the configured concurrency cap."""
        async def guarded(operation: Any) -> Any:
            async with self._semaphore:
                return await operation
        return await asyncio.gather(*(guarded(item) for item in operations))
