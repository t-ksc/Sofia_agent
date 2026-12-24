from __future__ import annotations

import asyncio

import pytest

from sofia_runtime.capabilities import CapabilityGrant, CapabilityPolicy, Decision, Effect
from sofia_runtime.capability_registry import SQLiteCapabilityRegistry


def test_registry_grant_revoke_and_audit_are_durable(tmp_path) -> None:
    async def scenario() -> None:
        database = str(tmp_path / "capabilities.sqlite3")
        registry = SQLiteCapabilityRegistry(database)
        parent = CapabilityPolicy((CapabilityGrant(
            "owner", "repo.read", frozenset({"repo-a"}),
            frozenset({Effect.READ}),
        ),))
        grant_ids = await registry.grant(
            owner_principal_id="owner", actor_principal_id="owner",
            parent_policy=parent,
            grants=(CapabilityGrant(
                "agent-1", "repo.read", frozenset({"repo-a"}),
                frozenset({Effect.READ}),
            ),),
        )
        assert len(grant_ids) == 1
        policy = await registry.policy_for_owner("owner")
        assert policy.authorize(
            principal_id="agent-1", capability="repo.read",
            scope="repo-a", effect=Effect.READ,
        ).decision is Decision.ALLOW

        assert await registry.revoke(
            grant_ids[0], owner_principal_id="owner", actor_principal_id="owner",
        )
        revoked_policy = await registry.policy_for_owner("owner")
        assert revoked_policy.authorize(
            principal_id="agent-1", capability="repo.read",
            scope="repo-a", effect=Effect.READ,
        ).decision is Decision.DENY

        audit = await registry.audit_log(
            owner_principal_id="owner", actor_principal_id="owner",
        )
        assert [entry["action"] for entry in audit] == ["revoke", "grant"]

        reopened = SQLiteCapabilityRegistry(database)
        assert (await reopened.policy_for_owner("owner")).grants == ()

    asyncio.run(scenario())


def test_registry_rejects_non_owner_and_privilege_escalation(tmp_path) -> None:
    async def scenario() -> None:
        registry = SQLiteCapabilityRegistry(str(tmp_path / "capabilities.sqlite3"))
        parent = CapabilityPolicy((CapabilityGrant(
            "owner", "repo.read", frozenset({"repo-a"}),
            frozenset({Effect.READ}),
        ),))
        with pytest.raises(PermissionError):
            await registry.grant(
                owner_principal_id="owner", actor_principal_id="attacker",
                parent_policy=parent,
                grants=(CapabilityGrant(
                    "agent", "repo.read", frozenset({"repo-a"}),
                    frozenset({Effect.READ}),
                ),),
            )
        with pytest.raises(PermissionError):
            await registry.grant(
                owner_principal_id="owner", actor_principal_id="owner",
                parent_policy=parent,
                grants=(CapabilityGrant(
                    "agent", "shell.execute", frozenset({"*"}),
                    frozenset({Effect.WRITE}),
                ),),
            )
        assert (await registry.policy_for_owner("owner")).grants == ()

    asyncio.run(scenario())


def test_registry_expired_grants_are_not_loaded(tmp_path, monkeypatch) -> None:
    async def scenario() -> None:
        registry = SQLiteCapabilityRegistry(str(tmp_path / "capabilities.sqlite3"))
        parent = CapabilityPolicy((CapabilityGrant(
            "owner", "repo.read", frozenset({"repo-a"}),
            frozenset({Effect.READ}),
        ),))
        await registry.grant(
            owner_principal_id="owner", actor_principal_id="owner",
            parent_policy=parent,
            grants=(CapabilityGrant(
                "agent", "repo.read", frozenset({"repo-a"}),
                frozenset({Effect.READ}),
            ),),
            expires_at=200.0,
        )
        monkeypatch.setattr("sofia_runtime.capability_registry.time.time", lambda: 201.0)
        assert (await registry.policy_for_owner("owner")).grants == ()

    asyncio.run(scenario())


def test_registry_rejects_non_finite_expiry(tmp_path) -> None:
    async def scenario() -> None:
        registry = SQLiteCapabilityRegistry(str(tmp_path / "capabilities.sqlite3"))
        parent = CapabilityPolicy((CapabilityGrant(
            "owner", "repo.read", frozenset({"repo-a"}),
            frozenset({Effect.READ}),
        ),))
        with pytest.raises(ValueError):
            await registry.grant(
                owner_principal_id="owner", actor_principal_id="owner",
                parent_policy=parent,
                grants=(CapabilityGrant(
                    "agent", "repo.read", frozenset({"repo-a"}),
                    frozenset({Effect.READ}),
                ),),
                expires_at=float("inf"),
            )

    asyncio.run(scenario())


def test_durable_worker_binds_live_registry_to_its_gateway(tmp_path) -> None:
    from types import SimpleNamespace

    from sofia_runtime.jobs import SQLiteJobStore
    from sofia_runtime.worker import DurableWorker

    async def scenario() -> None:
        registry = SQLiteCapabilityRegistry(str(tmp_path / "capabilities.sqlite3"))
        parent = CapabilityPolicy((CapabilityGrant(
            "owner", "repo.read", frozenset({"repo-a"}),
            frozenset({Effect.READ}),
        ),))
        brain = SimpleNamespace(gateway=SimpleNamespace())
        DurableWorker(
            SQLiteJobStore(str(tmp_path / "jobs.sqlite3")), brain,
            capability_registry=registry, owner_principal_id="owner",
            owner_capability_policy=parent,
        )
        loaded = await brain.gateway.capability_policy_provider()
        assert loaded.grants == parent.grants

    asyncio.run(scenario())
