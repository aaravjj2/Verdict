# Public HTTPS deployment

Update, 24 December 2026: the hosted showcase has since run in public for about a day; see `HOSTED-SHOWCASE.md`. The
status below is from 1 December.

Status, 1 December 2026 (M5): **nothing is deployed, and deployment is not authorized.** The configuration, startup commands and health checks below are ready and tested locally (loopback HTTP, SQLite, real Chrome). They are **not** verified on public HTTPS, on PostgreSQL, or behind a real proxy. No hosting account is configured on this workstation, and none was purchased or activated.

The deployment stays a synthetic sandbox: synthetic fixtures only, no real banking data, and no payment, disclosure delivery or funding capability. The released invite-only workspace refuses `DEMO_MODE=false` in production, and the worker refuses to run without `DEMO_MODE=true`; the one production path for a public demonstration is the hosted synthetic showcase (`SHOWCASE_MODE=true`, `DEMO_MODE=false`), documented in `docs/production/HOSTED-SHOWCASE.md`. It uses one origin and a visitor-isolated organization per visit, and reuses the same seeder, admission limits, quotas and sweeper.

## 1. Simplest architecture

One Linux host (or one container host) runs everything. A reverse proxy terminates TLS for the three sites:

| Component | Origin (example) | Process |
| --- | --- | --- |
| Lender workspace and control-plane API | `https://lender.example.com` | `uvicorn` on `127.0.0.1:8000`, behind the proxy |
| Worker | none (no inbound traffic) | `python -m mortgage.worker.main`, a separate process |
| Database | private | PostgreSQL 15+ (managed or local to the host) |
| Artifacts | private | `ARTIFACT_DIR` on a disk shared by the API and the worker |
| Harborline Insurance (simulated) | `https://insurer.example.org` | static files rendered by `tools/render_deployment.py`, served by the proxy |
| Keystone Title & Escrow (simulated) | `https://title.example.net` | static files, same |
| Model router | the visitor's choice | not ours; called from the visitor's browser with the visitor's key |

The three sites must be **separate registrable domains**: not subdomains of one another, and not one host on different ports. Startup validation refuses the same host or a subdomain, and warns when two share a parent domain, because only the Public Suffix List can say whether they are cross-site. Separate sites share no cookies or storage, so a BYOK key in the workspace is never readable by a counterparty page.

A single-host SQLite variant also works for a small demo: one API process with `EMBED_WORKER=true` and no separate worker. Startup warns about it, because SQLite serializes writers and the database cannot be shared between hosts.

`deploy/Caddyfile.example` is a reverse-proxy configuration for this layout (Caddy is free and obtains certificates itself). It has not been run here; Caddy is not installed on this workstation.

## 2. Configuration

Every value is read and validated once at startup (`Settings.from_env()` in `src/mortgage/db.py`, rules in `src/mortgage/config.py`). Startup fails and lists every problem instead of relaxing anything. The worker validates the same way.

Validation, in every environment:

- Each origin must be exact: `scheme://host[:port]`, with no path, query, fragment, credentials or wildcard.
- Plain `http` is accepted only for loopback hosts (`127.0.0.1`, `localhost`, `[::1]`).
- `TRUSTED_HOSTS` entries must be bare host names.

In addition, with `APP_ENV=production`:

- `PUBLIC_ORIGIN`, `TITLE_ORIGIN` and `INSURANCE_ORIGIN` are required and must use `https`.
- IPv6-literal hosts are refused, because a Content-Security-Policy cannot name them.
- The three sites must be separate, as described above.
- `STATIC_DEMO_TOKENS` must be false. The fixed `demo:<principal>` tokens are for local use only.
- `VIEW_URL_SECRET` must be set explicitly, with at least 32 characters.
- `TRUSTED_HOSTS` is required and must include the `PUBLIC_ORIGIN` host.
- `CSP_MODE=off` is refused.
- `DEMO_MODE` must stay true.

| Variable | Default | Meaning |
| --- | --- | --- |
| `APP_ENV` | `local` | `local` or `production` |
| `DATABASE_URL` | `sqlite:///./var/mortgage.db` | `postgresql+psycopg://user:pass@host/db` in production (install the `postgres` extra) |
| `ARTIFACT_DIR` | `./var/artifacts` | Quarantined uploads; shared by API and worker |
| `DEMO_MODE` | `true` | Must stay `true` |
| `VIEW_URL_SECRET` | random per process | HMAC key for short-lived artifact view links. Set it, so every process agrees |
| `STATIC_DEMO_TOKENS` | `true` locally, `false` in production | Accept `demo:<principal>` bearer tokens |
| `PUBLIC_ORIGIN` | unset | The lender origin, for example `https://lender.example.com` |
| `TITLE_ORIGIN`, `INSURANCE_ORIGIN` | unset | The two counterparty sites. They are granted CORS automatically |
| `TRUSTED_HOSTS` | `127.0.0.1,localhost,[::1],testserver` | Host headers the API answers. Anything else gets 421 `UNTRUSTED_HOST`. The MCP transport uses the same list |
| `CORS_ORIGINS` | none | Extra exact origins allowed to call the API (the counterparties are already included). Credentials are never allowed |
| `MODEL_ROUTER_ORIGINS` | Otari (3), OpenRouter, OpenAI, Anthropic, Google, Groq, Free-Pi | The routers the workspace may contact (`connect-src`). A router not listed here does not work, by design |
| `PARTNER_ORIGINS` | none | Other agentic-web sites whose published networks the workspace may fetch or frame. Not granted CORS |
| `CSP_MODE` | `enforce` | `enforce`, `report-only` or `off` (local only) |
| `HSTS` | `true` in production | `Strict-Transport-Security: max-age=31536000` |
| `SERVE_FRONTEND` | `false` | Serve the workspace and the film from the API process |
| `FRONTEND_OVERLAY_DIR` | unset | Rendered files with the deployment's origins, served in front of `frontend/` (see section 3) |
| `FRONTEND_HOME` | `/dossier/`; `/` in the hosted showcase | Where `/` redirects. `/` itself opens the landing page, which links to the public agent, the 3D introduction and the workspace |
| `EMBED_WORKER` | `false` | Run the worker inside the API process (single-process SQLite only) |
| `RATE_LIMIT_PER_MINUTE` | `600` | Per credential, per API process |
| `SESSION_CREATION_PER_MINUTE` | `20` | New sessions per client address per minute, shared by all processes |
| `SESSIONS_PER_HOUR` | `600` | New sessions per hour for everyone, shared by all processes |
| `MAX_ACTIVE_SESSIONS` | `1000` | Unexpired sessions at once. Beyond it: 429 `SESSION_CAPACITY` |
| `MAX_RUNS_PER_TENANT`, `MAX_ARTIFACTS_PER_TENANT`, `MAX_TASKS_PER_TENANT`, `MAX_RECORDS_PER_TENANT` | `200`, `200`, `500`, `500` | Per public session; the last one counts offers, questions, explanations, listed documents and discrepancies separately. Beyond them: 429 `QUOTA_EXCEEDED` |
| `WORKER_POLL_SECONDS` | `1.0` | Worker loop interval |

`.env.example` lists the same variables with local and production values. The effective configuration (no secrets and no database URL) is logged once at startup as the `configuration` record.

## 3. Origins in the browser files

The checked-in browser files name the local origins (lender `http://127.0.0.1:8010`, insurer `http://localhost:8082`, title `http://[::1]:8083`), and the JavaScript interop tests pin them. `tools/render_deployment.py` writes copies with the deployment's origins and validates them with the same rules as startup:

```bash
uv run python tools/render_deployment.py --out /srv/mortgage/rendered   # reads PUBLIC_ORIGIN, TITLE_ORIGIN, INSURANCE_ORIGIN
```

It produces three directories:

- `lender/`: an overlay for the API. Point `FRONTEND_OVERLAY_DIR` at it. It contains the coordinator's manifest, network (JSON and HOCON) and `js/peers.js`, and the public desk's (`/agent/`) manifest and network.
- `insurance/` and `title/`: the complete counterparty sites, whose `js/config.js` and bridge caller lists name the lender origin.

The render fails if any local origin remains or a JSON file no longer parses. The partner checks (`build_network.mjs --check`, `check_partner.mjs`) must then be run against the HTTPS origins. That has not been done, because there are none yet.

## 4. Browser security policy

`EdgeHeaders` (`src/mortgage/api/app.py`) handles every request before routing. It:

- refuses untrusted `Host` headers (421);
- drops every `Cookie` header, because the API uses bearer tokens only and the BYOK cookie mirror must never reach a route or a log;
- adds `Referrer-Policy: no-referrer` and `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=()`;
- adds HSTS when enabled;
- adds the page CSP to HTML.

The page CSP:

```
default-src 'self'; script-src 'self' 'sha256-<the film page's inline script>'; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:; font-src 'self'; media-src 'self';
connect-src 'self' <title> <insurance> <partners> <routers>; frame-src 'self' <title> <insurance> <partners>;
worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
```

- **Scripts.** There is no `'unsafe-inline'` or `'unsafe-eval'` for scripts. The film page's one inline script is allowed by its SHA-256 hash, computed from the served files at startup.
- **Styles.** `'unsafe-inline'` remains for styles, because the runtime injects style attributes.
- **Framing.** Only `/workspace/bridge/*` may be framed, and only by the two counterparties.
- **Sandbox worker.** The runtime's worker script keeps its own policy: `default-src 'none'; script-src blob:; connect-src 'none'; worker-src 'none'`.
- **Untrusted documents.** These are served with `sandbox; default-src 'none'`.
- **Local IPv6.** CSP cannot name an IPv6 literal, so the local `http://[::1]:8083` becomes `http://*:8083` (HTTP on that port only). Production refuses IPv6-literal origins.
- **Docs.** The interactive `/docs` and `/redoc` pages load third-party scripts and are disabled in production. `/openapi.json` stays available.

Verified locally in Chrome 158 at desktop and mobile sizes. The offline, AI-assisted (scripted router), workspace and intro verifiers all ran with the policy enforced and recorded zero CSP violations.

Counterparty sites need their own headers from the proxy. `deploy/Caddyfile.example` starts them in report-only mode, because they are not verified yet:

- `connect-src` covers the lender and the routers;
- `frame-src` covers the lender;
- `frame-ancestors` names the lender, for `/bridge/` only;
- the sandbox worker gets the same worker policy as the lender's.

## 5. Sessions, limits and cleanup

- Each public session is its own tenant: a private copy of the synthetic identities and four fixture loans. Tokens are random and stored only as SHA-256 digests, and they expire after 24 hours. Agents act only through run-scoped credentials.
- Session creation is limited in the database, so every API process shares the counts:
  - per client address per minute;
  - per hour for everyone;
  - by the number of unexpired sessions.

  The client address is stored only as a truncated digest. Behind a proxy, run uvicorn with `--proxy-headers --forwarded-allow-ips=<proxy address>` so the visitor's address is used, never the proxy's.
- Each session has quotas on agent runs, documents and tasks. The local seeded tenant is exempt (it has no public session).
- The per-credential request limit (`RATE_LIMIT_PER_MINUTE`) is per process memory. With N API processes, a credential gets up to N times the limit. The public limits above are shared.
- **Retention.** The worker ends expired sessions: it deletes their revoked or expired credentials, deactivates their identities, and marks the session `ended_at`. It works strictly per session tenant. It skips a session while any credential of that tenant is still live (an agent run that outlives the session's own token) or while an automation lease is held, so it cannot end access that someone is using. It never deletes loan versions, evaluations, decisions or the audit chain, which are immutable by design. Each pass is counted in the `sessions_retired` metric. Expired rate-limit windows are deleted after two hours.

## 6. Durable Offline Automation

Waiting workflows no longer need an open tab:

- **Persisted state.** `automation_state` (migration `0007`) records where each run stopped: its status, the pending confirmation, what it waits for, and the last loan event it observed.
- **Resume.** When a relevant event arrives, the worker queues one `advance_automation` job per waiting run. Relevant events are new evidence, a task submission, validation, rejection or expiry, a decision, a stale or expired proposal, or a readiness change. Events the run caused itself are excluded. The job resumes the run as its own agent principal, through the same capability gateway, budget and scope.
- **Human boundary.** The worker never confirms anything. A pending confirmation waits for the closer who authorized the run. They can answer from any tab or after a restart: `POST /v1/agent-runs/{id}/automation/resume` uses their own session, while the engine still acts only as the run.
- **Leases and fencing.** A process advances a run only while it holds the run's lease (30 s, renewed before every capability call). Every acquisition increments a fence. The gateway re-checks owner, fence and expiry inside the same transaction as every write, including the decision log, so a process whose lease expired or was taken over cannot commit anything.
- **Concurrent advances.** A second advance gets 409 `AUTOMATION_BUSY`. A worker job that sees busy retries with backoff, and is dead-lettered after 4 attempts. Duplicate events and redelivered jobs are absorbed by a dedupe key bound to the fence.
- **Bounds.** Automatic resumes per run are capped at 25. Cancelled, failed, completed or expired runs are never resumed, and neither are runs whose credential has been revoked or has expired.

Tested in `tests/integration/test_durable_automation.py` (14 tests): tab closed, process restart, concurrent workers, expired and taken-over leases, duplicate events, cancelled waiting runs, bounded resumes, and the authorizer-only resume. The offline browser verifier shows the same with the tab actually closed.

## 7. Worker reliability

- **Jobs.** Claims are compare-and-set with a 30 s lease. Every completion write checks `lease_owner` and `attempt`. Transient failures retry with jittered exponential backoff (capped at 60 s) up to `max_attempts`, then become `DEAD`. Permanent failures go straight to `DEAD`.
- **Outbox.** Deliveries use claim tokens (`SKIP LOCKED` on PostgreSQL) and idempotency keys. Uncertain outcomes become `UNCERTAIN` and are resolved by read-back, never re-sent.
- **Row lock order.** A transaction that locks several rows takes them in this order: organization (`tenant`), `membership`, `credential`, `demo_session`, `loan`, then a proposal or task, then the audit chain head. A revocation locks the partner's membership before the loan. Two writers go around it without waiting in a circle: sign-in ends another person's browser session before locking the member, and the session sweep skips (`SKIP LOCKED`) a session whose memberships or credentials are held.
- **Heartbeat.** Each worker upserts a `worker_heartbeat` row (`RUNNING`, `STOPPING`, `STOPPED`) every pass.
- **Graceful shutdown.** `SIGTERM` and `SIGINT` (and `SIGBREAK` on Windows) set the stop event. The job in hand finishes and records its outcome, nothing new is claimed, and the heartbeat ends `STOPPED`. Anything interrupted harder is recovered by lease expiry.
- **Each pass.** The worker queues waiting runs that have new events, runs jobs, reconciles uncertain deliveries, expires proposals and tasks, ends expired sessions, and drops old rate windows. Each part runs even if an earlier one failed.

## 8. Startup (production layout)

```bash
# once per release, on the host (Linux)
uv sync --frozen --extra postgres
set -a; . /etc/mortgage/mortgage.env; set +a          # the variables from section 2
uv run python tools/render_deployment.py --out /srv/mortgage/rendered
uv run python -c "from mortgage.db import Database, Settings; from mortgage.seed import bootstrap; print(bootstrap(Database(Settings.from_env().database_url)))"

# API (FRONTEND_OVERLAY_DIR=/srv/mortgage/rendered/lender, SERVE_FRONTEND=true, EMBED_WORKER=false)
uv run uvicorn mortgage.api.app:app --host 127.0.0.1 --port 8000 --proxy-headers --forwarded-allow-ips=127.0.0.1

# worker (one or more processes)
uv run python -m mortgage.worker.main
```

Run each process under a supervisor that sends `SIGTERM` on stop and restarts on exit (systemd, or the container runtime). The bootstrap line applies the migrations and the fixed synthetic identities. It is idempotent.

## 9. Health checks

| Check | Healthy | Use |
| --- | --- | --- |
| `GET /healthz` | 200 `{"status":"alive"}` | API liveness |
| `GET /readyz` | 200 when the database answers and the rule packs load, else 503 | API readiness (load balancer) |
| `GET /healthz/worker` | 200 when a worker's heartbeat is under 30 s old, else 503 (`none` or `stale`) | Worker liveness, from outside |
| `python -m mortgage.worker.main --check` | exit 0 with the same JSON | Worker liveness, from the host |

The worker report has counts only: running workers, the newest heartbeat, dead jobs, due jobs, the age of the oldest due job, and uncertain deliveries. It has no host names, worker ids or job contents. Alert on dead jobs, uncertain deliveries and a growing oldest-due age.

## 10. Remaining gates before any deployment

0. **Hosted showcase candidate.** The single-origin showcase (`docs/production/HOSTED-SHOWCASE.md`) is the reviewed deployment candidate: two-visitor isolation is tested locally and the Compose stack is rehearsed in CI. Public HTTPS, DNS, PostgreSQL-on-the-host and the backup/restore drill below still apply to it, and an owner decision is required before anything is published.

1. **PostgreSQL.** The migrations, the full test suite, the concurrency and worker-recovery tests, and browser workflows have never run against PostgreSQL. No PostgreSQL is available on this workstation (no server, client or listener; Docker and WSL are excluded). Run `tools/verify_postgres.ps1` against a disposable database (`MORTGAGE_TEST_POSTGRES_URL`) before anything else.
2. **HTTPS.** Render the origins and run the partner checks and every browser verifier against the real HTTPS origins, including the counterparty CSP in report-only mode, then enforced.
3. **Live model.** The live-model acceptance gate (`ACCEPTANCE.md`) is separate and still waits for a key (B1).
4. **Approval.** Explicit approval from the project owner. Deployment, purchases and remote pushes are not authorized.
