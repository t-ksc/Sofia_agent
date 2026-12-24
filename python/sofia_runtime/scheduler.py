"""Deterministic, bounded agent selection for Sofia's existing durable army."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Iterable, Mapping

from .capabilities import CapabilityPolicy, Effect


@dataclass(frozen=True, slots=True)
class AgentCandidate:
    agent_id: str
    role: str
    active: bool = True
    heartbeat_age_seconds: float | None = None
    labels: frozenset[str] = frozenset()


@dataclass(frozen=True, slots=True)
class AgentSelection:
    agent_id: str
    role: str
    current_load: int
    score: tuple[int, int, int, str]


class AgentScheduler:
    """Choose an eligible agent by grants, health, role affinity, then load.

    Selection is deterministic and side-effect free. It never starts agents,
    retries jobs, or grants capabilities.
    """

    def __init__(self, *, stale_after_seconds: float = 90) -> None:
        if stale_after_seconds <= 0:
            raise ValueError("stale_after_seconds must be positive")
        self.stale_after_seconds = stale_after_seconds

    def select(
        self,
        *,
        candidates: Iterable[AgentCandidate],
        policies: Mapping[str, CapabilityPolicy],
        loads: Mapping[str, int],
        scope: str,
        required_capabilities: tuple[str, ...] = (),
        required_effects: tuple[Effect, ...] = (),
        required_labels: tuple[str, ...] = (),
        preferred_role: str | None = None,
        max_agent_load: int = 64,
    ) -> AgentSelection:
        if not scope.strip() or max_agent_load < 1:
            raise ValueError("scope and positive max_agent_load are required")
        ranked: list[AgentSelection] = []
        for candidate in candidates:
            load = max(0, int(loads.get(candidate.agent_id, 0)))
            if not candidate.active or load >= max_agent_load:
                continue
            if not set(required_labels).issubset(candidate.labels):
                continue
            age = candidate.heartbeat_age_seconds
            if age is not None and age > self.stale_after_seconds:
                continue
            policy = policies.get(candidate.agent_id, CapabilityPolicy())
            eligible = True
            for capability in required_capabilities:
                if required_effects:
                    if any(policy.authorize(
                        principal_id=candidate.agent_id,
                        capability=capability,
                        scope=scope,
                        effect=effect,
                    ).decision.value == "deny" for effect in required_effects):
                        eligible = False
                        break
                elif not any(
                    grant.principal_id == candidate.agent_id
                    and grant.capability == capability
                    and ("*" in grant.scopes or scope in grant.scopes)
                    for grant in policy.grants
                ):
                    eligible = False
                    break
            if not eligible:
                continue
            stale_penalty = 1 if age is None else 0
            role_penalty = 0 if preferred_role is None or candidate.role == preferred_role else 1
            score = (stale_penalty, role_penalty, load, candidate.agent_id)
            ranked.append(AgentSelection(candidate.agent_id, candidate.role, load, score))
        if not ranked:
            raise LookupError("no eligible agent satisfies capability, health, and load constraints")
        return min(ranked, key=lambda item: item.score)
