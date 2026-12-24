from sofia_runtime.security import (
    ExecutionPolicy, ToolEffect, assert_tool_allowed, classify_tool_effects,
    effective_tool_effects, load_policy_from_env,
)


def test_unknown_tools_are_destructive_by_default() -> None:
    assert classify_tool_effects("unknown.plugin") == (ToolEffect.DESTRUCTIVE,)


def test_declared_plugin_effect_cannot_downgrade_unknown_tool() -> None:
    effects = effective_tool_effects("plugin.custom", (ToolEffect.READ,))
    assert ToolEffect.DESTRUCTIVE in effects
    try:
        assert_tool_allowed(ExecutionPolicy(), "plugin.custom", effects)
    except PermissionError:
        pass
    else:
        raise AssertionError("unknown plugins must remain privileged by default")


def test_browser_navigation_requires_network_not_browser_control() -> None:
    assert classify_tool_effects("browser.navigate") == (ToolEffect.NETWORK, ToolEffect.READ)


def test_reserved_namespace_cannot_downgrade_effects() -> None:
    effects = effective_tool_effects("desktop.process.run", (ToolEffect.READ,))
    assert ToolEffect.SHELL in effects
    assert ToolEffect.DESTRUCTIVE not in effects


def test_network_is_denied_by_default() -> None:
    policy = ExecutionPolicy()
    try:
        assert_tool_allowed(policy, "browser.goto", classify_tool_effects("browser.goto"))
    except PermissionError:
        pass
    else:
        raise AssertionError("network tools must be denied by default")


def test_environment_limits_are_bounded() -> None:
    policy = load_policy_from_env({"SOFIA_MAX_STEPS": "999", "SOFIA_MAX_TOOL_CALLS_PER_STEP": "99"})
    assert policy.max_steps == 50
    assert policy.max_tool_calls_per_step == 16


def test_production_shell_requires_hardened_docker_and_pinned_image() -> None:
    from sofia_runtime.security import assert_security_configuration

    policy = load_policy_from_env({"SOFIA_ALLOW_SHELL": "true"})
    base = {
        "NODE_ENV": "production",
        "SOFIA_CAPABILITY_SECRET": "test-capability-secret",
        "SOFIA_AUDIT_SECRET": "test-audit-secret",
        "SOFIA_ALLOW_SHELL": "true",
    }
    try:
        assert_security_configuration(policy, base)
    except ValueError as error:
        assert "SOFIA_SANDBOX_MODE=docker" in str(error)
    else:
        raise AssertionError("production shell must require a hardened Docker sandbox")

    valid = {
        **base,
        "SOFIA_SANDBOX_MODE": "docker",
        "SOFIA_SANDBOX_IMAGE": "node:22-alpine@sha256:" + "a" * 64,
    }
    assert_security_configuration(policy, valid)
