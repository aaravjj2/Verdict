# Portability

What this application needs from a host, what it must never assume, and the two deployment shapes that
are actually possible. Everything below was checked against this tree; anything not checked says so.

## 1 · Configuration

All configuration is environment variables, read once at startup and validated by
`src/mortgage/config.py`. An invalid set refuses to start and lists every reason. See
[.env.example](.env.example); `tools/serve.py` reads an optional `.env` (`ENV_FILE` to override) and
existing environment values win over the file.

| Variable | Effect | Local default |
| --- | --- | --- |
| `APP_ENV` | `local` / `production`; production tightens origins and secrets | `local` |
| `DATABASE_URL` | SQLAlchemy URL: SQLite file or `postgresql+psycopg://…` | `var/mortgage.db`; `var/data/verdict.db` with `.env.example` |
| `ARTIFACT_DIR` | Directory for uploaded and quarantined documents | `var/artifacts`; `var/data/artifacts` with `.env.example` |
| `DEMO_MODE` | `true` = legacy demo identities and tokens; `false` = the invite-only workspace | `false` from the launcher and `tools/provision_workspace.py`; a worker started by hand must be given it |
| `SHOWCASE_MODE` | `true` = the guided showcase, a separate synthetic organization for each visitor; not together with `DEMO_MODE` | `false` |
| `PUBLIC_ORIGIN` | The one origin a browser write is accepted from | derived from `--host/--port` |
| `TITLE_ORIGIN`, `INSURANCE_ORIGIN` | The two counterparty sites, when they are hosted separately | empty |
| `TRUSTED_HOSTS` | `Host` header allowlist | loopback names |
| `CORS_ORIGINS`, `PARTNER_ORIGINS` | Extra origins for API CORS and for CSP `connect-src` / `frame-src`, respectively | empty |
| `MODEL_ROUTER_ORIGINS` | The only AI providers the browser and the relay may contact, comma-separated. Setting it replaces the default list. For a model on the same computer, include for example `http://localhost:11434` (local use only; a production server takes HTTPS alone) | Otari (3), OpenRouter, OpenAI, Anthropic, Google, Groq, Free-Pi, Kilo |
| `VIEW_URL_SECRET` | HMAC key for short-lived artifact view links (≥32 chars in production) | empty locally |
| `CSP_MODE`, `HSTS` | Browser policy (`enforce` / `report-only` / `off`). Off is local only. | `enforce`, `false` |
| `SERVE_FRONTEND`, `FRONTEND_OVERLAY_DIR` | Whether the API mounts `frontend/` in demo or showcase mode, and an overlay directory in front of it. The launcher mounts the frontend itself. | `false`, empty |
| `EMBED_WORKER` | Run the worker inside the API process (SQLite single-process deployments, and Vercel) | `false` |
| `ARTIFACT_STORE` | Where uploaded files go: empty for `ARTIFACT_DIR`, `database`, or `s3://bucket/prefix` | empty |
| `RATE_LIMIT_PER_MINUTE`, `WORKER_POLL_SECONDS` | Throughput knobs | `600`, `1.0` |

`HOST` and `PORT` are read by the launcher (`--host` / `--port` win).

## 2 · Paths, drives and machine names

* `src/` and `frontend/` contain **no absolute paths and no drive letters**. Paths come from
  `DATABASE_URL`, `ARTIFACT_DIR`, `FRONTEND_OVERLAY_DIR` and the package root, resolved at runtime.
* The acceptance drivers use the browser that `uv run --with playwright playwright install chromium` provides, or
  the Chrome named by `MORTGAGE_CHROME`. This affects test tooling only, never the product.
* Hardcoded loopback names exist in exactly one place, `config.py` (`LOOPBACK_HOSTS`,
  `LOCAL_TRUSTED_HOSTS`) plus the loopback check that decides whether a session may be issued over
  plain HTTP in local mode. They are deliberate: they make `localhost`, `127.0.0.1` and `[::1]` separate
  sites on purpose.
* The launcher binds loopback by default. Pass `--host` only when a proxy fronts the process, and keep
  `PUBLIC_ORIGIN` equal to the address the browser actually uses.

## 3 · Origin, cookies and the API

* The session cookie is `HttpOnly; SameSite=Strict; Path=/`, `Secure` when the browser-facing origin uses
  HTTPS. A `SameSite=Strict` cookie does not travel across sites, so an API on another origin needs a
  proxy on the same site or an explicit CORS + cookie-domain decision that this release does not
  include.
* Browser writes must carry `Origin` equal to `PUBLIC_ORIGIN` and `X-Verdict-Request: 1`. Two host
  names for one instance (`localhost` and `127.0.0.1`) are two origins: pick one.
* Artifact view links are HMAC-signed and short lived, so `VIEW_URL_SECRET` must be identical across
  every process that signs or verifies them.
* Keep the invite-only frontend, /v1, and SSE on one browser origin. A host may run upstream
  services separately behind that origin. The frontend override changes API URLs, while the API's
  cross-origin policy is for bearer requests and does not allow credentialed browser sessions.

## 4 · Runtime services

| Need | Behaviour |
| --- | --- |
| HTTP process | Required. Uvicorn serves the API and the static product; there is no function handler. The process can run in a serverless container that is stopped when idle, as on Vercel ([deploy/VERCEL.md](deploy/VERCEL.md)). |
| Worker process | Required for uploads, deliveries and sweeps. The launcher starts one child; on a platform with no process supervision, run `python -m mortgage.worker.main` as a second service with the same environment, `DEMO_MODE=false` included. |
| Persistent filesystem | Required for the SQLite file and `ARTIFACT_DIR`. Both must survive a restart — the acceptance run proves state and audit head survive one. With PostgreSQL and `ARTIFACT_STORE=database`, as on Vercel, durable state is in the database. |
| Outbound network | Needed only for optional features: the model relay (`/v1/model-relay`) sends a signed-in user's requests to an allowlisted AI provider with that user's key, and `ARTIFACT_STORE=s3://…` calls the bucket. No email, payment or vendor call is made. |
| Scheduled jobs | Not required; retention and expiry are swept by the worker on its poll interval. |
| TLS | Required for anything but loopback: the cookie is `Secure` over HTTPS, and production mode refuses plain HTTP origins. |
| Time zone | All timestamps are stored and served in UTC (`tzdata` is a dependency); the machine zone is irrelevant. |
| Ports | One port for HTTP (default `8100`). Nothing else is listened on. |

The launcher starts the API before spawning the worker. Both apply migrations at startup under a lock,
so a separately started worker can also start first.

**Health checks**: `GET /healthz` (liveness, no database), `GET /readyz` (database reachable,
rule packs load), `GET /healthz/worker` (heartbeat freshness), and
`python -m mortgage.worker.main --check` for a supervisor that wants the worker to self-report.

**Live updates**: `GET /v1/loans/{id}/events` is SSE with a per-loan monotonic cursor; resume with
`Last-Event-ID`. Any proxy in front must not buffer `text/event-stream`. The browser falls back to a
refetch when the stream drops, so buffering degrades freshness, not correctness.

**Shutdown**: `SIGTERM`/`SIGINT` (and `SIGBREAK` on Windows) make uvicorn drain, then the launcher
terminates the worker and waits up to 15 s before killing it. Work is lease-based, so an abrupt kill is
recoverable: the next worker reclaims the job after the lease expires.

## 5 · Known configuration conflict (read before deploying)

`config.py` accepts `APP_ENV=production` only with `DEMO_MODE=true` (the synthetic sandbox) or
`SHOWCASE_MODE=true` (the guided showcase). The invite-only workspace needs `DEMO_MODE=false` (the launcher's
default), and its provisioning command refuses demo mode. **Therefore `APP_ENV=production` does not start the
invite-only workspace.** It runs with `APP_ENV=local`, which is what the acceptance evidence covers. The hosted
demonstration runs `APP_ENV=production` with `SHOWCASE_MODE=true`. Resolving the conflict for the invite-only
workspace is a product decision; it was not changed because it alters a security posture.

## 6 · Storage options

* **SQLite** — verified. One API process and one worker, both on the same filesystem. `EMBED_WORKER=true`
  is acceptable for a single-process deployment.
* **PostgreSQL** — the dialect-specific migrations, advisory-lock migration guard and `psycopg` extra
  exist. The full Python suite passes on PostgreSQL 16, and the hosted stack runs on it. Other versions were not
  tried.
* **Artifacts** — a local directory, or the database (`ARTIFACT_STORE=database`) where copies of the server share no
  disk; both verified. An S3 adapter exists behind the `s3` extra; it was not exercised here.

## 7 · Deployment options

**Option A — run the whole application on Agentplace.**
Needs: a long-lived Python 3.13 process (uv or a prebuilt virtualenv), a persistent volume mounted at
the working directory for `var/data/`, TLS termination in front, and either process supervision for two
processes or `--no-worker` plus a second service. The platform must allow a single instance: with SQLite
there is exactly one API process. This is the closest match to what was verified, because everything
runs as it does locally. Its risk is the platform's process and disk model, which is unknown here.

**Option B — keep the backend on a host we control, narrow authenticated interface on Agentplace.**
The backend stays where its tested process model holds, and Agentplace hosts the static product
(`frontend/`) or an authenticated thin client that calls a deliberately small subset of `/v1`
(loan read, evaluation read, proposal create/decide, task read). This avoids depending on Agentplace for
state, but it needs a cookie/CORS decision (see §3), and the "narrow" API must be chosen with the same
policy checks — not a proxy that bypasses them. Nothing in Option B is implemented here.

Neither option was implemented. What is deployed today is the guided showcase on Vercel (§8). The choice belongs to the receiving team.

## 8 · Container files

* `Dockerfile` with `deploy/compose.showcase.yml` — the guided showcase with PostgreSQL. Tested on one machine
  (see [KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md)), and the CI job `showcase` builds and rehearses it. The image
  starts `uvicorn` with two workers; the Compose file runs the queue worker as a separate service.
* `Dockerfile.vercel` — the hosted demonstration: one container with the worker inside it
  ([deploy/VERCEL.md](deploy/VERCEL.md)).
* `deploy/compose.prod.yml` — three origins with TLS. Prepared, not yet run against a live server
  ([deploy/README.md](deploy/README.md)). It pins `APP_ENV=production`, and `deploy/.env.example` sets
  `DEMO_MODE=true`, so it runs the synthetic sandbox, not the invite-only workspace (§5).

To run on one machine without containers, use the launcher ([QUICKSTART.md](QUICKSTART.md)).
