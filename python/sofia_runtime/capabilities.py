"""Principal-scoped, extensible capability policy for Sofia agents.

This module deliberately separates capability availability from execution:
tools can be registered without being globally enabled, and each agent receives
only the capabilities explicitly delegated to its principal.
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum
import re


_CAPABILITY_NAME = re.compile(r"^[a-z][a-z0-9_.:-]{1,127}$")


class Effect(StrEnum):
    READ = "read"
    WRITE = "write"
    EXTERNAL = "external"
    DESTRUCTIVE = "destructive"


class Decision(StrEnum):
    ALLOW = "allow"
    REQUIRE_APPROVAL = "require_approval"
    DENY = "deny"


@dataclass(frozen=True, slots=True)
class CapabilityGrant:
    """A capability explicitly granted to one principal."""

    principal_id: str
    capability: str
    scopes: frozenset[str] = frozenset({"*"})
    effects: frozenset[Effect] = frozenset({Effect.READ})
    approval_required: bool = False

    def __post_init__(self) -> None:
        if not self.principal_id.strip():
            raise ValueError("principal_id must not be empty")
        if not _CAPABILITY_NAME.fullmatch(self.capability):
            raise ValueError("invalid capability name")
        if not self.scopes or any(not scope.strip() for scope in self.scopes):
            raise ValueError("at least one non-empty scope is required")
        if not self.effects:
            raise ValueError("at least one effect is required")


@dataclass(frozen=True, slots=True)
class Authorization:
    decision: Decision
    reason: str


class CapabilityPolicy:
    """Evaluate exact principal grants without global tool allow/deny lists."""

    def __init__(self, grants: tuple[CapabilityGrant, ...] = ()) -> None:
        self._grants = tuple(grants)

    @property
    def grants(self) -> tuple[CapabilityGrant, ...]:
        return self._grants

    def authorize(
        self,
        *,
        principal_id: str,
        capability: str,
        scope: str,
        effect: Effect,
    ) -> Authorization:
        if not principal_id.strip() or not scope.strip():
            return Authorization(Decision.DENY, "missing_principal_or_scope")
        if not _CAPABILITY_NAME.fullmatch(capability):
            return Authorization(Decision.DENY, "invalid_capability")
        grant = next(
            (
                item for item in self._grants
                if item.principal_id == principal_id
                and item.capability == capability
                and ("*" in item.scopes or scope in item.scopes)
                and effect in item.effects
            ),
            None,
        )
        if grant is None:
            return Authorization(Decision.DENY, "capability_not_granted")
        if grant.approval_required or effect in {Effect.EXTERNAL, Effect.DESTRUCTIVE}:
            return Authorization(Decision.REQUIRE_APPROVAL, "approval_required")
        return Authorization(Decision.ALLOW, "explicit_grant")

    def delegate(
        self,
        *,
        parent_principal_id: str,
        child_principal_id: str,
        requested: tuple[CapabilityGrant, ...],
    ) -> "CapabilityPolicy":
        """Create child grants as a strict subset of the parent's authority."""
        if not parent_principal_id.strip() or not child_principal_id.strip():
            raise ValueError("parent and child principal IDs are required")
        delegated: list[CapabilityGrant] = []
        for request in requested:
            if request.principal_id != child_principal_id:
                raise ValueError("requested grant belongs to another principal")
            parent = next(
                (
                    item for item in self._grants
                    if item.principal_id == parent_principal_id
                    and item.capability == request.capability
                ),
                None,
            )
            if parent is None:
                raise PermissionError(f"parent lacks {request.capability}")
            scopes = request.scopes & parent.scopes
            if "*" in parent.scopes:
                scopes = request.scopes
            elif "*" in request.scopes:
                scopes = parent.scopes
            effects = request.effects & parent.effects
            if not scopes or not effects:
                raise PermissionError("delegation would exceed parent authority")
            delegated.append(
                CapabilityGrant(
                    principal_id=child_principal_id,
                    capability=request.capability,
                    scopes=frozenset(scopes),
                    effects=frozenset(effects),
                    approval_required=(
                        request.approval_required or parent.approval_required
                    ),
                )
            )
        return CapabilityPolicy(tuple(delegated))
