# Python application runtime with the Rust native extension.
FROM python:3.12-slim-bookworm AS builder
ENV PIP_DISABLE_PIP_VERSION_CHECK=1
ENV PATH="/root/.cargo/bin:${PATH}"
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential curl ca-certificates \
    && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
       | sh -s -- -y --profile minimal --default-toolchain stable \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY pyproject.toml README.md ./
COPY python ./python
COPY rust ./rust
RUN python -m pip install --no-cache-dir --upgrade pip maturin \
    && rustc --version \
    && maturin build --release --features python --out /wheels

FROM python:3.12-slim-bookworm AS runtime
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    SOFIA_STATE_DIR=/var/lib/sofia
# bubblewrap + util-linux provide the optional, fail-closed local process sandbox.
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates bubblewrap util-linux \
    libatomic1 libglib2.0-0 libnss3 libnspr4 libdbus-1-3 \
    libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libx11-6 libxcomposite1 \
    libxdamage1 libxext6 libxfixes3 libxrandr2 libgbm1 libxcb1 \
    libxkbcommon0 libasound2 libpango-1.0-0 libcairo2 libdrm2 \
    libxshmfence1 \
    && command -v bwrap \
    && command -v prlimit \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /wheels /wheels
RUN python -m pip install --no-cache-dir /wheels/*.whl "playwright>=1.48,<2" \
    && python -m playwright install chromium \
    && rm -rf /wheels \
    && useradd --create-home --uid 10001 sofia \
    && mkdir -p /var/lib/sofia /ms-playwright \
    && chown -R sofia:sofia /var/lib/sofia /home/sofia \
    && chmod -R a+rX /ms-playwright
WORKDIR /app
COPY --chown=sofia:sofia python ./python
ENV PYTHONPATH=/app/python
USER sofia
EXPOSE 8080
# Railway injects PORT (normally 8080); do not bind only to the local default 8000.
CMD ["/bin/sh", "-c", "exec uvicorn sofia_runtime.app:app --app-dir /app/python --host 0.0.0.0 --port ${PORT:-8080}"]
