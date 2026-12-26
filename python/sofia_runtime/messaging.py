"""Fail-closed messaging access policy for shared Sofia deployments."""
from __future__ import annotations

import os
from dataclasses import dataclass
from typing import Mapping


@dataclass(frozen=True, slots=True)
class MessagingIdentity:
    platform: str
    user_id: str
    conversation_id: str


@dataclass(frozen=True, slots=True)
class MessagingAccessPolicy:
    """Separate user and conversation allowlists; an empty allowlist denies access."""
    allowed_users: frozenset[str]
    allowed_conversations: frozenset[str]
    enabled: bool = False
    owner_only: bool = False

    def allows(self, identity: MessagingIdentity) -> bool:
        if not self.enabled or not identity.user_id or not identity.conversation_id:
            return False
        if identity.user_id not in self.allowed_users or identity.conversation_id not in self.allowed_conversations:
            return False
        if self.owner_only:
            # Owner-only reporting maps one private user to that same private chat.
            if identity.user_id != identity.conversation_id:
                return False
            if identity.conversation_id.startswith("-"):
                return False
            if len(self.allowed_users) != 1 or len(self.allowed_conversations) != 1:
                return False
        return True


def _csv_ids(raw: str) -> frozenset[str]:
    return frozenset(x.strip() for x in raw.split(",") if x.strip())


def load_messaging_policy(environ: Mapping[str, str] | None = None,
                          *, platform: str = "telegram") -> MessagingAccessPolicy:
    env = os.environ if environ is None else environ
    prefix = "SOFIA_TELEGRAM" if platform == "telegram" else "SOFIA_DISCORD"
    users = _csv_ids(env.get(f"{prefix}_ALLOWED_USER_IDS", ""))
    conversations = _csv_ids(env.get(f"{prefix}_ALLOWED_CHAT_IDS", ""))
    enabled = env.get(f"{prefix}_ENABLED", "false").strip().lower() == "true"
    owner_only = platform == "telegram"
    if owner_only:
        owner = next(iter(users), "")
        owner_chat = next(iter(conversations), "")
        owner_configured = (
            len(users) == 1
            and len(conversations) == 1
            and owner == owner_chat
            and not owner_chat.startswith("-")
        )
        # Telegram is owner-only: multi-user, group, or mismatched IDs disable access.
        return MessagingAccessPolicy(users, conversations, enabled and owner_configured, True)
    # A configured integration without both allowlists is deliberately disabled.
    return MessagingAccessPolicy(users, conversations, enabled and bool(users) and bool(conversations), False)
