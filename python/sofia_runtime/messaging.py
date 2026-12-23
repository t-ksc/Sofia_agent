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

    def allows(self, identity: MessagingIdentity) -> bool:
        if not self.enabled or not identity.user_id or not identity.conversation_id:
            return False
        return identity.user_id in self.allowed_users and identity.conversation_id in self.allowed_conversations


def load_messaging_policy(environ: Mapping[str, str] | None = None,
                          *, platform: str = "telegram") -> MessagingAccessPolicy:
    env = os.environ if environ is None else environ
    prefix = "SOFIA_TELEGRAM" if platform == "telegram" else "SOFIA_DISCORD"
    users = frozenset(x.strip() for x in env.get(f"{prefix}_ALLOWED_USER_IDS", "").split(",") if x.strip())
    conversations = frozenset(
        x.strip() for x in env.get(f"{prefix}_ALLOWED_CHAT_IDS", "").split(",") if x.strip()
    )
    enabled = env.get(f"{prefix}_ENABLED", "false").strip().lower() == "true"
    # A configured integration without both allowlists is deliberately disabled.
    return MessagingAccessPolicy(users, conversations, enabled and bool(users) and bool(conversations))
