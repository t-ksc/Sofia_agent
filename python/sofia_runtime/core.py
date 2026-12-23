"""Narrow Rust-core boundary with an always-available Python fallback."""
from __future__ import annotations

try:  # Built by maturin when the optional native extension is enabled.
    from . import _sofia_core as _native
except ImportError:  # Development and unsupported platforms remain functional.
    _native = None


def native_available() -> bool:
    return _native is not None


def classify_effects(tool_name: str) -> tuple[str, ...]:
    if _native is not None:
        return tuple(_native.classify_effects(tool_name))
    from .security import classify_tool_effects
    return tuple(effect.value for effect in classify_tool_effects(tool_name))


def sha256_hex(value: bytes) -> str:
    if _native is not None:
        return str(_native.sha256_hex(value))
    import hashlib
    return hashlib.sha256(value).hexdigest()
