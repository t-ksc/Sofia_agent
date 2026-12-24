# Build the Python package and its optional Rust/PyO3 extension.
FROM python:3.12-slim AS builder

ENV CARGO_HOME=/usr/local/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    PATH=/usr/local/cargo/bin:${PATH} \
    PIP_DISABLE_PIP_VERSION_CHECK=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*

RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --profile minimal

WORKDIR /src
COPY pyproject.toml ./
COPY python ./python
COPY rust ./rust

# Build a wheel containing the Python runtime and native Rust extension,
# plus wheels for all declared runtime dependencies.
RUN python -m pip wheel --no-cache-dir --wheel-dir=/wheels .

# Runtime image deliberately excludes compilers and Rust toolchains.
FROM python:3.12-slim AS runtime

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    SOFIA_API_HOST=0.0.0.0 \
    SOFIA_API_PORT=8080 \
    SOFIA_STATE_DIR=/var/lib/sofia

RUN apt-get update && apt-get install -y --no-install-recommends \
      bubblewrap util-linux ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --home-dir /home/sofia --shell /usr/sbin/nologin sofia \
    && mkdir -p /var/lib/sofia \
    && chown -R sofia:sofia /var/lib/sofia

COPY --from=builder /wheels /wheels
RUN python -m pip install --no-cache-dir --no-index --find-links=/wheels sofia-agent-runtime \
    && rm -rf /wheels

WORKDIR /app
USER sofia

EXPOSE 8080
VOLUME ["/var/lib/sofia"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD python -c "import os, urllib.request; port = os.environ.get('PORT', '8080'); urllib.request.urlopen(f'http://127.0.0.1:{port}/health', timeout=3)"

CMD ["sh", "-c", "exec uvicorn sofia_runtime.app:app --host 0.0.0.0 --port ${PORT:-8080}"]
