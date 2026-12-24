"""ASGI compatibility entrypoint for Railway's FastAPI auto-detection.

The production Docker image starts ``sofia_runtime.app:app`` directly. Some
Railway sandbox launchers instead default to ``uvicorn main:app``; keep both
entrypoints pointed at the same application instance.
"""
from __future__ import annotations

import sys
from pathlib import Path

_PYTHON_SOURCE = Path(__file__).resolve().parent / "python"
if str(_PYTHON_SOURCE) not in sys.path:
    sys.path.insert(0, str(_PYTHON_SOURCE))

from sofia_runtime.app import app  # noqa: E402

__all__ = ["app"]
