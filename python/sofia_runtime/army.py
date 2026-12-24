"""Bounded multi-agent task orchestration built on Sofia's durable job store."""
from __future__ import annotations

import asyncio
import uuid
from dataclasses import dataclass
from typing import Any, Iterable

from .capabilities import CapabilityGrant, CapabilityPolicy
from .jobs import SQLiteJobStore
from .agent_directory import SQLiteAgentDirectory


@dataclass(frozen=True, slots=True)
class AgentSpec:
    agent_id: str
    role: str
    capabilities: tuple[CapabilityGrant, ...] = ()


@dataclass(frozen=True, slots=True)
class AgentTask:
    agent_id: str
    task: str
    payload: dict[str, Any] | None = None
    capability_scope: str = "default"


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
    ) -> None:
        if min(max_agents, max_tasks_per_team, max_concurrent_workers) < 1:
            raise ValueError("army limits must be positive")
        self.store = store
        self.agent_directory = agent_directory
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
            if agent.agent_id == owner or agent.agent_id in by_id:
                raise ValueError("agent IDs must be unique and distinct from the owner")
            by_id[agent.agent_id] = agent
            delegated[agent.agent_id] = parent_policy.delegate(
                parent_principal_id=owner,
                child_principal_id=agent.agent_id,
                requested=agent.capabilities,
            )

        for task in task_list:
            if task.agent_id not in by_id:
                raise ValueError(f"task references unknown agent: {task.agent_id}")
            if not task.task.strip():
                raise ValueError("task text must not be empty")
            if not task.capability_scope.strip():
                raise ValueError("task capability_scope must not be empty")
            if task.payload and any(key in task.payload for key in (
                "team_id", "agent_id", "agent_principal_id",
                "agent_role", "owner_principal_id", "capability_scope",
            )):
                raise ValueError("task payload cannot override reserved orchestration fields")

        # Persist trusted identities before enqueueing; a configured Worker will
        # refuse execution for identities that are absent, paused, or revoked.
        if self.agent_directory is not None:
            for agent in agent_list:
                await self.agent_directory.register(
                    owner_principal_id=owner,
                    agent_id=agent.agent_id,
                    role=agent.role,
                )

        team_id = str(uuid.uuid4())
        records = await self.store.submit_many([
            {
                "task": task.task,
                # Keep ownership on the durable job for owner-scoped list/cancel.
                "principal_id": owner,
                "execution_principal_id": task.agent_id,
                "capability_scope": task.capability_scope,
                "payload": {
                    **(task.payload or {}),
                    "team_id": team_id,
                    "agent_id": task.agent_id,
                    "agent_role": by_id[task.agent_id].role,
                    "owner_principal_id": owner,
                },
            }
            for task in task_list
        ])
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

    async def run_bounded(self, operations: Iterable[Any]) -> list[Any]:
        """Run already-authorized async operations under the configured concurrency cap."""
        async def guarded(operation: Any) -> Any:
            async with self._semaphore:
                return await operation
        return await asyncio.gather(*(guarded(item) for item in operations))
