"""Initial Python API shell. Existing TypeScript API remains authoritative until parity gates pass."""

from fastapi import FastAPI

app = FastAPI(title="Sofia Agent", version="0.1.0")


@app.get("/health", tags=["system"])
async def health() -> dict[str, str]:
    return {"status": "ok", "runtime": "python", "migration": "scaffold-only"}
