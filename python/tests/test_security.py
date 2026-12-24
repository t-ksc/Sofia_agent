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


def test_browser_navigation_uses_browser_capability_not_unrestricted_network() -> None:
    assert classify_tool_effects("browser.navigate") == (ToolEffect.BROWSER, ToolEffect.READ)
    policy = ExecutionPolicy()
    assert_tool_allowed(policy, "browser.navigate", classify_tool_effects("browser.navigate"))


def test_reserved_namespace_cannot_downgrade_effects() -> None:
    effects = effective_tool_effects("desktop.process.run", (ToolEffect.READ,))
    assert ToolEffect.SHELL in effects
    assert ToolEffect.DESTRUCTIVE not in effects


def test_unrestricted_network_is_denied_by_default() -> None:
    policy = ExecutionPolicy()
    try:
        assert_tool_allowed(policy, "custom.network", (ToolEffect.NETWORK,))
    except PermissionError:
        pass
    else:
        raise AssertionError("unrestricted network tools must be denied by default")


def test_environment_limits_are_bounded() -> None:
    policy = load_policy_from_env({"SOFIA_MAX_STEPS": "999", "SOFIA_MAX_TOOL_CALLS_PER_STEP": "99"})
    assert policy.max_steps == 50
    assert policy.max_tool_calls_per_step == 16



def test_sandboxed_terminal_requires_shell_but_not_network_permission() -> None:
    effects = classify_tool_effects("terminal.run")
    assert effects == (ToolEffect.SHELL,)
    policy = ExecutionPolicy(allow_shell=True, allow_network=False)
    assert_tool_allowed(policy, "terminal.run", effects)
