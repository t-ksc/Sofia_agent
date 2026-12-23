from sofia_runtime.core import classify_effects, native_available, sha256_hex
from sofia_runtime.security import classify_tool_effects


def test_native_or_fallback_effect_classifier_matches_python_contract() -> None:
    names = [
        "browser.goto", "browser.navigate", "browser.screenshot",
        "desktop.workspace.read_file", "workspace.write_file",
        "terminal.run", "git.run", "unknown.plugin.tool",
    ]
    for name in names:
        assert classify_effects(name) == tuple(effect.value for effect in classify_tool_effects(name))


def test_native_or_fallback_sha256_is_stable() -> None:
    assert sha256_hex(b"sofia") == "86846e84f9bfb2053a4823193843d22a0be24a75d304d6f8a2e4d2fac445efaa"
