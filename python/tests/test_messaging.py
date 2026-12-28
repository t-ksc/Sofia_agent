from sofia_runtime.messaging import MessagingAccessPolicy, MessagingIdentity, load_messaging_policy


def test_private_reporting_requires_exact_user_and_chat_allowlists() -> None:
    policy = load_messaging_policy({
        "SOFIA_TELEGRAM_ENABLED": "true",
        "SOFIA_TELEGRAM_ALLOWED_USER_IDS": "123",
        "SOFIA_TELEGRAM_ALLOWED_CHAT_IDS": "123",
    })
    assert policy.allows(MessagingIdentity("telegram", "123", "123"))
    assert not policy.allows(MessagingIdentity("telegram", "999", "123"))
    assert not policy.allows(MessagingIdentity("telegram", "123", "999"))
    mismatched = load_messaging_policy({
        "SOFIA_TELEGRAM_ENABLED": "true",
        "SOFIA_TELEGRAM_ALLOWED_USER_IDS": "123",
        "SOFIA_TELEGRAM_ALLOWED_CHAT_IDS": "456",
    })
    assert not mismatched.allows(MessagingIdentity("telegram", "123", "456"))


def test_messaging_fails_closed_when_allowlist_missing() -> None:
    policy = load_messaging_policy({"SOFIA_TELEGRAM_ENABLED": "true"})
    assert not policy.allows(MessagingIdentity("telegram", "123", "456"))
