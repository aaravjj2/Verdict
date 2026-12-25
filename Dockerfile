# Verdict control plane: one image for the API, the worker and one-off tools (migrations, render, backups).
# Build:  docker build -t verdict .
# The image holds no secrets and no data; configuration comes from the environment (see deploy/.env.example).

FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim AS build
WORKDIR /app
ENV UV_COMPILE_BYTECODE=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
# Dependencies first so code edits don't invalidate the dependency layer.
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --extra postgres --extra s3 --no-install-project
COPY src ./src
COPY db ./db
COPY fixtures ./fixtures
COPY frontend ./frontend
COPY peers ./peers
COPY tools/render_deployment.py tools/serve_peers.py tools/upload_backup.py tools/healthcheck.py ./tools/
COPY README.md ./
RUN uv sync --locked --no-dev --extra postgres --extra s3

FROM python:3.13-slim-bookworm
RUN groupadd --system verdict && useradd --system --gid verdict --home /app --shell /usr/sbin/nologin verdict
WORKDIR /app
COPY --from=build --chown=verdict:verdict /app /app
# Writable data directory (a volume in production); everything else stays read-only.
RUN mkdir -p /app/var && chown verdict:verdict /app/var
ENV PATH=/app/.venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1
USER verdict
EXPOSE 8000
# The probe must send a trusted Host: the API answers 421 to any other, so a headerless probe would
# report a healthy server as permanently unhealthy. tools/healthcheck.py derives it from TRUSTED_HOSTS.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["python", "tools/healthcheck.py"]
# --lifespan on: a server whose worker or tools could not start stops, instead of answering without them.
# --proxy-headers so rate limits and logs see the visitor, trusting only the Caddy container on the compose network.
CMD ["uvicorn", "mortgage.api.app:app", "--host", "0.0.0.0", "--port", "8000", "--workers", "2", \
     "--lifespan", "on", "--proxy-headers", "--forwarded-allow-ips", "*"]
