"""Python API entrypoint for the additive Sofia migration runtime."""
from fastapi import FastAPI

app = FastAPI(title="Sofia Agent", version="0.2.0")


@app.get("/health", tags=["system"])
async def health() -> dict[str, str]:
    """Liveness only; readiness must be added when dependencies are composed."""
    return {"status": "ok", "runtime": "python", "migration": "in-progress"}
