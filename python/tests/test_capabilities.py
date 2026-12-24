from sofia_runtime.capabilities import (
    CapabilityGrant, CapabilityPolicy, Decision, Effect,
)


def test_explicit_read_capability_is_available_without_global_tool_switch() -> None:
    policy = CapabilityPolicy((CapabilityGrant(
        "owner", "browser.navigate", frozenset({"public-web"}),
        frozenset({Effect.READ}),
    ),))
    result = policy.authorize(
        principal_id="owner", capability="browser.navigate",
        scope="public-web", effect=Effect.READ,
    )
    assert result.decision is Decision.ALLOW


def test_ungranted_capability_is_denied() -> None:
    result = CapabilityPolicy().authorize(
        principal_id="owner", capability="shell.execute",
        scope="project", effect=Effect.WRITE,
    )
    assert result.decision is Decision.DENY


def test_external_and_destructive_effects_always_require_approval() -> None:
    policy = CapabilityPolicy((CapabilityGrant(
        "owner", "browser.submit", frozenset({"account"}),
        frozenset({Effect.EXTERNAL, Effect.DESTRUCTIVE}),
    ),))
    for effect in (Effect.EXTERNAL, Effect.DESTRUCTIVE):
        result = policy.authorize(
            principal_id="owner", capability="browser.submit",
            scope="account", effect=effect,
        )
        assert result.decision is Decision.REQUIRE_APPROVAL


def test_child_delegation_cannot_exceed_parent_scope_or_effects() -> None:
    parent = CapabilityPolicy((CapabilityGrant(
        "parent", "workspace.write", frozenset({"repo-a"}),
        frozenset({Effect.READ, Effect.WRITE}),
    ),))
    child = parent.delegate(
        parent_principal_id="parent",
        child_principal_id="child",
        requested=(CapabilityGrant(
            "child", "workspace.write", frozenset({"repo-a", "repo-b"}),
            frozenset({Effect.READ, Effect.WRITE}),
        ),),
    )
    assert child.authorize(
        principal_id="child", capability="workspace.write",
        scope="repo-a", effect=Effect.WRITE,
    ).decision is Decision.ALLOW
    assert child.authorize(
        principal_id="child", capability="workspace.write",
        scope="repo-b", effect=Effect.WRITE,
    ).decision is Decision.DENY


def test_child_cannot_receive_capability_parent_does_not_have() -> None:
    parent = CapabilityPolicy()
    try:
        parent.delegate(
            parent_principal_id="parent", child_principal_id="child",
            requested=(CapabilityGrant(
                "child", "shell.execute", frozenset({"project"}),
                frozenset({Effect.WRITE}),
            ),),
        )
    except PermissionError:
        pass
    else:
        raise AssertionError("expected privilege escalation to be rejected")


def test_approval_requirement_is_inherited_by_child() -> None:
    parent = CapabilityPolicy((CapabilityGrant(
        "parent", "workspace.write", frozenset({"repo"}),
        frozenset({Effect.WRITE}), approval_required=True,
    ),))
    child = parent.delegate(
        parent_principal_id="parent", child_principal_id="child",
        requested=(CapabilityGrant(
            "child", "workspace.write", frozenset({"repo"}),
            frozenset({Effect.WRITE}),
        ),),
    )
    assert child.authorize(
        principal_id="child", capability="workspace.write",
        scope="repo", effect=Effect.WRITE,
    ).decision is Decision.REQUIRE_APPROVAL
