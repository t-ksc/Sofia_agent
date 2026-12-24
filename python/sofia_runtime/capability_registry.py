"""Durable, owner-scoped capability grant registry with an audit trail.

The registry stores authorization state only. Callers must authenticate the
actor and supply the authoritative parent policy from trusted server state.
"""
from __future__ import annotations

import json
import math
import sqlite3
import time
import uuid
from pathlib import Path
from typing import Any, Iterable

from .capabilities import CapabilityGrant, CapabilityPolicy, Effect


class SQLiteCapabilityRegistry:
    """Persist capability grants and revocations in a transactional SQLite DB."""

    def __init__(self, database: str) -> None:
        self.database = database
        Path(database).parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS capability_grants (
                    id TEXT PRIMARY KEY,
                    owner_principal_id TEXT NOT NULL,
                    principal_id TEXT NOT NULL,
                    capability TEXT NOT NULL,
                    scopes_json TEXT NOT NULL,
                    effects_json TEXT NOT NULL,
                    approval_required INTEGER NOT NULL,
                    created_by TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    expires_at REAL,
                    revoked_at REAL,
                    revoked_by TEXT
                );
                CREATE INDEX IF NOT EXISTS capability_grants_active
                    ON capability_grants(owner_principal_id, principal_id, revoked_at, expires_at);
                CREATE TABLE IF NOT EXISTS capability_audit (
                    id TEXT PRIMARY KEY,
                    grant_id TEXT NOT NULL,
                    owner_principal_id TEXT NOT NULL,
                    actor_principal_id TEXT NOT NULL,
                    action TEXT NOT NULL CHECK(action IN ('grant','revoke')),
                    occurred_at REAL NOT NULL,
                    details_json TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS capability_audit_owner
                    ON capability_audit(owner_principal_id, occurred_at);
            """)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        return db

    async def grant(
        self,
        *,
        owner_principal_id: str,
        actor_principal_id: str,
        parent_policy: CapabilityPolicy,
        grants: Iterable[CapabilityGrant],
        expires_at: float | None = None,
    ) -> tuple[str, ...]:
        """Grant child principals only strict subsets of trusted owner authority."""
        owner, actor = owner_principal_id.strip(), actor_principal_id.strip()
        if not owner or actor != owner:
            raise PermissionError("only the authenticated owner may grant capabilities")
        now = time.time()
        if expires_at is not None and (not math.isfinite(expires_at) or expires_at <= now):
            raise ValueError("expires_at must be a finite timestamp in the future")

        requested = tuple(grants)
        if not requested:
            raise ValueError("at least one grant is required")
        checked: list[CapabilityGrant] = []
        for item in requested:
            if item.principal_id == owner:
                raise ValueError("owner grants cannot be created through child delegation")
            delegated = parent_policy.delegate(
                parent_principal_id=owner,
                child_principal_id=item.principal_id,
                requested=(item,),
            )
            checked.extend(delegated.grants)

        ids = tuple(str(uuid.uuid4()) for _ in checked)

        def write() -> None:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                for grant_id, item in zip(ids, checked, strict=True):
                    db.execute(
                        """INSERT INTO capability_grants
                           (id,owner_principal_id,principal_id,capability,scopes_json,
                            effects_json,approval_required,created_by,created_at,expires_at)
                           VALUES(?,?,?,?,?,?,?,?,?,?)""",
                        (grant_id, owner, item.principal_id, item.capability,
                         json.dumps(sorted(item.scopes)),
                         json.dumps(sorted(effect.value for effect in item.effects)),
                         int(item.approval_required), actor, now, expires_at),
                    )
                    db.execute(
                        """INSERT INTO capability_audit
                           (id,grant_id,owner_principal_id,actor_principal_id,action,occurred_at,details_json)
                           VALUES(?,?,?,?,?,?,?)""",
                        (str(uuid.uuid4()), grant_id, owner, actor, "grant", now,
                         json.dumps({"principal_id": item.principal_id,
                                     "capability": item.capability,
                                     "expires_at": expires_at})),
                    )
                db.commit()
        import asyncio
        await asyncio.to_thread(write)
        return ids

    async def revoke(
        self, grant_id: str, *, owner_principal_id: str, actor_principal_id: str,
    ) -> bool:
        owner, actor = owner_principal_id.strip(), actor_principal_id.strip()
        if not owner or actor != owner:
            raise PermissionError("only the authenticated owner may revoke capabilities")
        now = time.time()

        def write() -> bool:
            with self._connect() as db:
                db.execute("BEGIN IMMEDIATE")
                row = db.execute(
                    """SELECT id FROM capability_grants
                       WHERE id=? AND owner_principal_id=? AND revoked_at IS NULL""",
                    (grant_id, owner),
                ).fetchone()
                if row is None:
                    db.rollback()
                    return False
                db.execute(
                    "UPDATE capability_grants SET revoked_at=?,revoked_by=? WHERE id=?",
                    (now, actor, grant_id),
                )
                db.execute(
                    """INSERT INTO capability_audit
                       (id,grant_id,owner_principal_id,actor_principal_id,action,occurred_at,details_json)
                       VALUES(?,?,?,?,?,?,?)""",
                    (str(uuid.uuid4()), grant_id, owner, actor, "revoke", now, "{}"),
                )
                db.commit()
                return True
        import asyncio
        return await asyncio.to_thread(write)

    async def policy_for_owner(self, owner_principal_id: str) -> CapabilityPolicy:
        owner = owner_principal_id.strip()
        if not owner:
            raise ValueError("owner_principal_id is required")
        now = time.time()

        def read() -> tuple[CapabilityGrant, ...]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT principal_id,capability,scopes_json,effects_json,approval_required
                       FROM capability_grants
                       WHERE owner_principal_id=? AND revoked_at IS NULL
                         AND (expires_at IS NULL OR expires_at>?)
                       ORDER BY created_at,id""",
                    (owner, now),
                ).fetchall()
            return tuple(
                CapabilityGrant(
                    principal_id=row["principal_id"],
                    capability=row["capability"],
                    scopes=frozenset(json.loads(row["scopes_json"])),
                    effects=frozenset(Effect(value) for value in json.loads(row["effects_json"])),
                    approval_required=bool(row["approval_required"]),
                )
                for row in rows
            )
        import asyncio
        return CapabilityPolicy(await asyncio.to_thread(read))

    def attach_policy_provider(
        self,
        gateway: Any,
        *,
        owner_principal_id: str,
        base_policy: CapabilityPolicy,
    ):
        """Attach live grant resolution to an API or separately launched worker gateway.

        The trusted base policy is supplied by host composition; persisted child
        grants are refreshed before each tool authorization.
        """
        owner = owner_principal_id.strip()
        if not owner:
            raise ValueError("owner_principal_id is required")

        async def load_current_policy() -> CapabilityPolicy:
            persisted = await self.policy_for_owner(owner)
            return CapabilityPolicy(tuple(base_policy.grants) + tuple(persisted.grants))

        gateway.capability_policy_provider = load_current_policy
        return load_current_policy

    async def audit_log(
        self, *, owner_principal_id: str, actor_principal_id: str, limit: int = 100,
    ) -> list[dict[str, object]]:
        owner, actor = owner_principal_id.strip(), actor_principal_id.strip()
        if not owner or actor != owner:
            raise PermissionError("only the authenticated owner may read capability audit history")
        bounded = max(1, min(limit, 500))

        def read() -> list[dict[str, object]]:
            with self._connect() as db:
                rows = db.execute(
                    """SELECT grant_id,actor_principal_id,action,occurred_at,details_json
                       FROM capability_audit WHERE owner_principal_id=?
                       ORDER BY occurred_at DESC,id DESC LIMIT ?""",
                    (owner, bounded),
                ).fetchall()
            return [
                {"grant_id": row["grant_id"], "actor_principal_id": row["actor_principal_id"],
                 "action": row["action"], "occurred_at": row["occurred_at"],
                 "details": json.loads(row["details_json"])}
                for row in rows
            ]
        import asyncio
        return await asyncio.to_thread(read)
