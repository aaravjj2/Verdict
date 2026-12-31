# Architecture

## Processes

```
browser ──HTTP──►  uvicorn  (tools/serve.py)
                     │  FastAPI /v1  +  static frontend/  (same origin)
                     │
                     └──SQL──►  SQLite file  ◄──SQL──  worker  (subprocess, same database)
                                 │
                                 └──  artifact store (ARTIFACT_DIR: quarantined + accepted documents)
```

* **One origin.** The session cookie is `HttpOnly; SameSite=Strict; Path=/` and the API rejects a
  browser write whose `Origin` is not `PUBLIC_ORIGIN`, so the frontend and the API must be served from
  one origin. `tools/serve.py` mounts `frontend/` last, after every `/v1` route, so static files never
  shadow the API. `frontend/config.js` exists for the case where the static product is hosted
  elsewhere: set `window.VERDICT_CONFIG.apiOrigin` and the client sends `credentials: "include"`.
* **One worker.** Durable work (document intake, outbox delivery, sweeps, lease recovery) runs in
  `mortgage.worker.main`, started as a child process by the launcher so a crash does not take the API
  with it, and stopped with it. Leases are in the database, so a hard kill is safe: another worker
  picks the job up when its lease expires. SQLite allows exactly one API process and one worker
  process; there is no horizontal scaling on SQLite.
* **Migrations** are applied at API and worker startup under a process lock, with `BEGIN IMMEDIATE` on SQLite
  or a transaction advisory lock on PostgreSQL, and recorded in `schema_migrations`. A second start applies
  nothing. `db/migrations/` holds 0001–0025; eight of them (0002, 0004, 0008, 0013, 0015, 0018, 0019, 0025) have
  separate SQLite and PostgreSQL files, 31 files in all.

## Authority model

| Layer | Decides |
| --- | --- |
| `arbiter/` | Pure functions: tolerances, cure, finance charge, APR. No I/O, no clock, no database. |
| `policy/` | Default-deny RBAC with loan scope, the proposal firewall (action allowlist, taint→sink, service principals barred from human-only actions), rule-pack selection. |
| `services/` | The only writers: loans and versions, evaluations, tasks, artifacts, proposals and decisions, audit chain, events, accounts. Every mutation is one transaction with its audit event. |
| `api/` | Transport: parse, authorize, call one service, map domain errors to the envelope (`code`, `correlation_id`). |
| `frontend/` | Renders server state and posts intent. It holds no rule, no tolerance and no authority. |

## Data model (the parts that matter)

* `loan` + `loan_version` — the case is the version history. A version is written for every accepted
  state change; nothing is mutated in place. `GET /v1/loans/{id}` returns the current snapshot and
  `latest_evaluation_id`. A loan created with purpose `COMPARISON` (Verify Documents) reports readiness
  `COMPARISON_ONLY`: uploads are kept as evidence, and evaluations, proposals, requests, draft edits and agent
  runs are refused.
* `evaluation` — immutable output of the arbiter for one version: amounts, APR, findings, and
  `release_allowed` (always false).
* `artifact` — an uploaded document with its lifecycle (`QUARANTINED → INGESTED / REFUSED`,
  `APPLIED`). Three reads are kept distinct and are never conflated: **latest attempted**,
  **document of record** (newest not refused), **accepted disclosure** (newest `APPLIED`, the only one
  that may govern or supersede).
* `task` — a scoped evidence request to one counterparty, with `access_revoked_at`. Revocation expires
  the task and denies every projection of it; a task-scoped membership is also deactivated and its
  sessions revoked, while an organization-level peer keeps its other work.
* `proposal` + `decision` — canonical intent hashed as `intent_hash`; a decision needs an idempotency
  key, the matching intent and `expected_version`, the approver role, a different human than the
  proposer, a live rule pack and fresh evidence (new evidence ⇒ `STALE`).
* `audit_event` — append-only, per-loan hash chain: each row carries the previous hash, so tampering or
  truncation is detectable. `GET /v1/loans/{id}/audit/verify` re-walks it; `tools/verify_audit.py`
  does the same with the standard library only.
* `domain_event` + `outbox` + `job` — the browser's live view (SSE, cursor per loan), delivery, and
  durable work with leases and a retry budget.

## Request path

```
POST /v1/…  →  session cookie or bearer  →  Ctx (principal, tenant)
            →  Origin + X-Verdict-Request check (browser writes)  →  Idempotency-Key where required
            →  policy.authorize(action, loan scope)  →  service (one transaction: rows + audit + event + outbox)
            →  JSON response  →  the screen re-reads the read model and repaints
```

Domain and request validation errors have top-level `code`, `message`, `correlation_id` and `details` fields. A stale write is `409`,
a policy refusal `403`, a missing/expired session `401`.

## Frontend

`frontend/` is a static, dependency-free ES-module application; there is no build step and no bundler.

| Path | Role |
| --- | --- |
| `index.html`, `landing.*` | The landing page; the introduction film is `media/film/*.mp4` with a settled poster frame. |
| `dossier/` | The production dossier page, self-contained. |
| `signin.html`, `auth.js` | Sign-in and single-use invitation acceptance. |
| `app.html`, `shared/ws/` | The workspace shell, routing, and screens (overview, loans, tasks, activity, approvals, investigation, settings). |
| `lib/` | `api.js` (same-origin fetch, CSRF header, error envelope), `state.js` (session and store), `contracts.js` (field and task contracts shared with the server vocabulary), `format.js` (money and rates). |
| `shared/ws/live.js` | SSE with `Last-Event-ID` resume; falls back to a refetch when the stream drops. |
| `fonts/` | Self-hosted Inter, IBM Plex Mono, Cormorant Garamond with `OFL-LICENSES.txt`. |
| `workspace/` | The backend's reference workspace, kept only as a fixture for its acceptance harness. No product screen links to it. |

## Failure behaviour

| Failure | Behaviour |
| --- | --- |
| Worker dies | API keeps serving reads; uploads queue; `/healthz/worker` goes stale; a restarted worker resumes from the lease. |
| API restarts | Sessions and state are in the database; a signed-in tab keeps its cookie and the case resumes at the same version and audit head (verified: step `restart_recovery`). |
| Audit write fails | The whole transaction rolls back; no state without a receipt. |
| Evidence arrives after a proposal | The proposal becomes `STALE`; approval is refused until it is re-proposed. |
| Counterparty credential revoked | Task projections return 401/404 for that credential, submissions stay readable to lender staff, and the audit chain is untouched. |
| Browser origin changes | Writes are refused (`403`); reads still work. |
