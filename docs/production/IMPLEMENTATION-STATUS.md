# Implementation status

Updated 2026-12-04 (round 1). Branch state unchanged (base `66274ee`; nothing pushed or deployed). The operational UI lives in `frontend/workspace/` (including the integrated Calibrated Ledger server-state view at `frontend/workspace/js/views/ledger.js` and `frontend/workspace/css/ledger.css`). The Verdict dossier intro is the public homepage: `/` serves the film-first landing in `frontend/index.html` (the same `desktop.mp4`/`mobile.mp4` the dossier plays); the legacy Closing Engine film remains reachable at `/v3-performance/`. Workspace routes, loan deep links and approval links open immediately, reloading them never replays the intro, and **Replay intro** in the workspace header plays the dossier on request and returns to the same page (D20). Canonical local demo: `uv run python tools/serve_demo.py --port 8030` (one process; the stale `mortgage-backend` copies on 8000/8010 were retired).

Round 1 verification (2026-12-04): `node --test tests/js/*.test.mjs` passes 36/36, `uv run pytest -q` passes 290 tests, and `uv run --with playwright python tools/verify_intro_navigation.py --url http://127.0.0.1:8030` passes desktop and mobile, motion and reduced (`evidence/round1/intro-navigation.json`, 0 page errors, 0 CSP violations). The legacy film at `/v3-performance/` stays reachable but no workspace control links to it (`tests/js/intro_routes.test.mjs`).

Round 2 verification (2026-12-04): `services/proposals.py` `_field_lookup` issues one scoped `field_evidence` SELECT per request (`IN` + expanding bindparam) instead of one per operation, in the same create/decide transactions with the same loan-scope join and no caching. Measured `field_evidence` selects per request (`tools/measure_field_lookup.py`): 1/10/20 ops 1/10/20 → 1/1/1, 50 ops across five requests 50 → 5, duplicate refs 2 → 1, field-referencing correction at create and decide 2/2 → 1/1; unauthorized 0 → 0 and field-free correction 0 → 0. `uv run pytest -q` passes 299 tests (`tests/integration/test_proposal_query_counts.py` covers batching, duplicates, missing fields, cross-loan scope, unauthorized, blocked receipts and the decision re-check); `node --test tests/js/*.test.mjs` passes 36/36. Two independent reviewers ran the code: all must-fixes applied (decision-path coverage, cross-loan scope test, unreachable 500-id chunk loop removed, dead import removed). Vibe-shield static scan: 0 findings in the changed files; its repo-wide 542 pre-existing findings (frontend lab/creative/peer runtime files) are untouched.

## Milestones

| Milestone | State |
|---|---|
| M0–M2: backend control plane, the four workflows, the workspace, sessions, scoped MCP credentials, audit verification | Done earlier |
| M3: genuine agent execution in the browser | **Provisionally accepted, deterministic.** Live model gate prepared and self-tested; not yet run (B1) |
| M4: agentic-web interop | **Provisionally accepted, deterministic.** Tested against Cognizant's reference sites at three levels, on the browser mock |
| Offline Automation | **Provisionally accepted.** Keyless deterministic engine, the default on the Agents tab (D18) |
| M5: deployment readiness and reliability | **Done locally (SQLite receipts recorded at `66274ee`).** Intro navigation, durable worker-resumed automation with database leases and fencing, validated environment configuration and browser policy, worker health and graceful shutdown, shared public rate limits, quotas, safe session cleanup, deployment render tool and documentation. PostgreSQL unverified (B3) |
| M6: consolidated production remediation (`mortgage-m6-consolidated-20261202c`) | **SQLite Python suite has a recorded passing JUnit receipt. Full local M6 acceptance is not claimed.** `evidence/m6-remediation/sqlite-tests.xml`: tests=243, errors=0, failures=0, skipped=0, time=39.302, timestamp `2026-12-02T11:06:40.118768-05:00`. That receipt is Python only. The 23 JS tests are expected and were not executed. Node tests, OpenAPI re-export, Ruff, and PostgreSQL B3 remain unverified. Fenced invocation/transition/release post-lock verification, DB-backed hashed per-principal rate limiting with 429 contract and opportunistic cleanup, single-transaction session admission+creation with cross-hour sentinel lock, consistent lock hierarchy (`rate_window` → `agent_run` → `automation_state` → `demo_session` → `loan` → `audit_chain_head`), serialized SQLite/PostgreSQL migrations, `FOR UPDATE SKIP LOCKED` job claiming, normalized origins, local-only `FRONTEND_HOME` redirect validation, and fail-closed MCP host/auth/rate preflight |
| Remaining checks | The 243-test result is the Python SQLite suite only. The 23 JS tests (`tests/js/interop.test.mjs`, `tests/js/spec_profile.test.mjs`) are a separate expected suite and were not executed for this receipt. OpenAPI re-export and Ruff are unverified. B1, B2, B3, and B4 remain open |

Details: `ACCEPTANCE.md` (evidence and receipts), `DEPLOYMENT-ARCHITECTURE.md` (configuration, startup, health checks), `DECISIONS.md` (D19–D21 for M5), `HACKATHON-CONFORMANCE.md`.

## Blockers and open gates

- **B1 — no inference credential.** The live-model gate needs your Otari or OpenRouter key. The harness never prints or stores it, and it runs paid requests only with `--accept-inference-costs`. No paid inference has been initiated. Offline Automation evidence never counts towards this gate.
- **B2 — no official validator.** The spec's validator is not published. Conformance is checked with the skill's scripts, our tests and real Chrome.
- **B3 — PostgreSQL: verified locally on 2026-12-02.** The full Python suite (271 tests, including the concurrent
  worker, lease-fencing and decision-race tests) passed against PostgreSQL 16.2 on a disposable loopback
  `mortgage_test` database (`MORTGAGE_TEST_POSTGRES_URL`), with the same count passing on SQLite. The only failures
  found were three tests using SQLite-only `?` placeholders, now fixed. CI (`.github/workflows/ci.yml`) runs the suite
  on a PostgreSQL 16 service on every push. Not yet verified: a production-sized database or a deployed host.
  Previous status, kept for history: **no PostgreSQL.** No PostgreSQL server, client or listener is authorized/running on this workstation, and Docker and WSL are excluded. Migration concurrency now uses `pg_advisory_lock` on PostgreSQL (`BEGIN IMMEDIATE` + statement-level execution on SQLite), `Worker.claim` and `Worker._claim_delivery` both use `FOR UPDATE SKIP LOCKED` on PostgreSQL, and session/quota/audit locks follow a strict global hierarchy, **but PostgreSQL remains BLOCKED and unverified**. SQLite tests never count toward PostgreSQL acceptance. Note: `tools/verify_postgres.ps1` uses Docker; for native Windows verification against an operator-provisioned disposable loopback `mortgage_test` database, see `evidence/m6-remediation/M6-CONSOLIDATED-REPORT.md`. Older 138-test audit evidence in `evidence/backend-audit/` is preserved untouched.
- **B4 — HTTPS deployment unverified.** (Update, 24 December 2026: an early version ran in public for about a day; the current one has not. See `HOSTED-SHOWCASE.md`.) No hosting resource is authorized or available (the only external resource is the GitHub repository). The production configuration is validated by tests and the render tool, but no public HTTPS host, TLS certificate or `deploy/Caddyfile.example` has been exercised. Deployment is not authorized.
- **Known limits and M6 status.** `RATE_LIMIT_PER_MINUTE` is now shared in the database (`rate_window` with truncated SHA-256 principal/tenant/run digests, explicit `429 RATE_LIMITED` details, rollback on refusal, and opportunistic stale-bucket cleanup). `docs/openapi.json` includes the M3–M5 routes. `LocalEventLogAdapter` is thread-safe within one process (`threading.Lock`) and remains a single-host local JSONL sink rather than a multi-host broker. `evidence/live/live-FAILED.png` is an older pre-existing failure capture preserved per non-destructive worktree rules (not a live-gate pass). The SQLite Python suite has a recorded passing JUnit receipt at `evidence/m6-remediation/sqlite-tests.xml` (tests=243, errors=0, failures=0, skipped=0, time=39.302, timestamp `2026-12-02T11:06:40.118768-05:00`). That file is Python evidence only. The 23 JS tests remain expected and were not executed. OpenAPI re-export and Ruff remain unverified, so full local M6 acceptance is not claimed.
- **Port 8000.** The pre-existing serve_demo on port 8000 is not running. This work did not stop it and has not restarted it.

## Startup (local, Windows, no WSL or Docker)

```powershell
cd C:\Users\tld\DevOS\projects\mortgage-backend
$env:PATH = "C:\Users\tld\DevOS\tools\node-v24.22.3-win-x64;$env:PATH"
uv run python tools/serve_demo.py --port 8010 --new-run   # lender with an embedded worker: http://127.0.0.1:8010/
uv run python tools/serve_peers.py                         # Harborline http://localhost:8082/, Keystone http://[::1]:8083/
uv run python tools/scripted_router.py                     # deterministic tests only: http://127.0.0.1:8790/v1
uv run python tools/serve_reference.py                     # reference interop only: Cognizant's sites on 8080/8081, lab caller on 8086
```

Health: `GET /healthz` (process alive), `GET /readyz` (database and rule packs), `GET /healthz/worker` (200 while a worker has a fresh heartbeat and no dead jobs, else 503). Production startup is in `DEPLOYMENT-ARCHITECTURE.md` §8.

**Keyless use (default).** Only the lender is needed, and it works with internet access disabled.
1. Open `http://127.0.0.1:8010/workspace/`, start a session, open a loan and go to its Agents tab. **Offline Automation** is selected.
2. Select **Authorize offline automation run**. The engine works until it needs you: confirm or decline each request and proposal, and approve proposals as a different person in Approvals.
3. While the run waits, you can close the tab. When new evidence, a task submission or a decision arrives, the worker resumes the run; any confirmation it reaches waits for you on the Agents tab.

**Live use (AI-assisted).**
1. On the Agents tab, select **AI-assisted**.
2. In **AI model**, choose Otari or OpenRouter, paste your key, select **Test connection** (free), then **Use this setup**.
3. Authorize the run and chat. AI-assisted runs still live in their tab (D11).

**Deterministic AI-path testing.** In AI-assisted mode, choose "Other OpenAI-compatible router", with router `http://127.0.0.1:8790/v1`, model `neuro-san-mock-scripted` and any placeholder key. The panel, the badge and every reply say it is not a model.

## M5 changed-file inventory (since `9f34171`)

New:

- `src/mortgage/config.py`: origin validation, site separation, production checks, CSP construction, startup description.
- `src/mortgage/automation/lease.py`: lease acquisition, renewal, release and fence checks.
- `src/mortgage/services/quotas.py`: per-session resource quotas.
- `db/migrations/0007_durable_operations.sql`: `automation_state`, worker heartbeats, shared rate windows.
- `tests/integration/test_durable_automation.py` (14 tests) and `tests/integration/test_operations.py` (18 tests).
- `tools/render_deployment.py` (HTTPS origin render and check) and `tools/verify_intro_navigation.py`.
- `deploy/Caddyfile.example` (unverified example).
- `evidence/intro/` (intro navigation report and screenshots).

Modified:

- Backend:
  - `src/mortgage/api/app.py`: trusted hosts, CSP, HSTS, Permissions-Policy, `/healthz/worker`, session admission, production docs off, render overlay, automation resume route;
  - `src/mortgage/api/mcp_server.py`: MCP hosts and origins from configuration;
  - `src/mortgage/db.py`: new settings and environment parsing;
  - `src/mortgage/automation/engine.py` and `__init__.py`: persisted state, lease and fence, worker resumes;
  - `src/mortgage/worker/main.py`: heartbeat, health, graceful shutdown, session and rate-window sweeps, automation wake-up, bounded retries;
  - `src/mortgage/services/sessions.py`: shared rate limits and capacity;
  - `src/mortgage/services/agents.py`, `artifacts.py`, `tasks.py`: quotas;
  - `src/mortgage/services/loans.py`: writes carry the lease fence, so they commit only while it is current;
  - `src/mortgage/logs.py`: log keys.
- Frontend:
  - `frontend/workspace/js/app.js`: no film on workspace loads; Replay intro;
  - `frontend/workspace/js/api.js`: `resumeAutomation`;
  - `frontend/workspace/js/agent/offline.js`: adopts worker-advanced and ended runs;
  - `frontend/v3-performance/engine.js`: a comment, and the reduced-motion return link. The artwork is unchanged.
- Tools: `tools/serve_demo.py` (explicit origins, validated); `tools/verify_offline_browser.py` (tab closed during Demo B); `tools/verify_agents_browser.py` and `tools/verify_workspace_browser.py` (CSP-compatible predicates, CSP violation check).
- Configuration and docs: `.gitignore`, `.env.example`, `README.md`, `docs/production/*.md`.
- Evidence regenerated by the final runs: `evidence/agents/`, `evidence/offline/`, `evidence/workspace/`, `evidence/interop/`, `evidence/backend-audit/`, `evidence/live/`.

Local only, never committed (ignored): `var/` (databases, server and router logs, receipts `var/receipt-*.log`, upstream checkouts, probes, `var/stale-evidence/` with earlier failure captures, `var/deploy/` render output), `.venv/`, caches, `.env`.

The checkpoint is reviewable with `git show --stat HEAD` and reversible with `git reset --soft HEAD~1`.
