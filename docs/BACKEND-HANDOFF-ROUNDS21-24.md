# Backend candidate — Rounds 21–24 handoff

Everything below was run in this isolated candidate tree. The canonical repository
(`../Verdict`, commit `18dcb31dcdc63cd142dce72400ffb26df2d34507`) was never modified, and nothing was committed,
pushed or deployed.

- Tree: `<projects>\Verdict-backend-refinement`
- Baseline identity: canonical commit `18dcb31…` (`evidence/baseline-HEAD.txt`)
- Suite: **343 passed** (`uv run --locked pytest -o addopts= -q`), 133 s, Windows local SQLite
- Contract: backward compatible in both modes — no removed route, no removed property, no newly required input
  (`evidence/contract-rounds21-24-workspace.json`, `evidence/contract-rounds21-24-demo.json`)
- Diff and inventory: `evidence/refinement.diff`, `evidence/changed-files.txt`

## 1. What changed in Rounds 21–24 (and nothing else)

| Area | Change | Why |
|---|---|---|
| `services/loans.py` | New `document_of_record()`: the newest closing-disclosure upload that was **not refused**. `disclosure_gate()` derives from it; `latest_disclosure()` still reports the newest upload. SQL twin `DISCLOSURE_HELD` rewritten to match. | A refused upload could hide an unresolved intake, and could hide a *valid* upload from a pending job. |
| `services/artifacts.py` | Intake supersession now consults the document of record, not the newest row. | A refused upload no longer discards a valid one ("superseded"). |
| `services/loans.py` | `closing_workflow()` decides who must act from the document of record (`disclosure_of_record_state`), not the newest upload. | A refusal on top of an in-flight intake must leave the case waiting for the worker. |
| `services/queries.py` | Dashboard totals, approvals rows, portfolio workflow and the work queue use the same gate/twin. | A rejected-after-accepted loan was counted "HELD" by totals and blocked in `/v1/approvals` while `/v1/decisions` accepted it. |
| `contracts.py` | `ClosingWorkflow.disclosure_of_record_state` (additive). | Makes the authority legible to the client. |
| `services/tasks.py` | `submission_receipt()` compares a task-bound credential's `task_scope_id` with the requested task. `submission_views()` is one projection for every task read, and carries `receipt_url`. | Role is not task authorization. A fresh browser had no way to discover its receipts. |
| `db/migrations/0015_disclosure_hold_derived.{sqlite,postgres}.sql` | Re-derives readiness for rows a previous release marked `REQUIRED_DISCLOSURE_UNRESOLVED`. | Those rows disagreed with the derived gate after the upgrade. |
| `tools/export_openapi.py` | Regenerate / `--check` both OpenAPI exports from the app. | Round 24 needs a runtime-generated contract. |
| `tools/round23_legacy_db_check.py` | Seeds a database with the **canonical** tree in a child process, then opens it with this candidate. | Proves the upgrade on a database the accepted backend wrote. |

No new service, queue, framework, dependency or infrastructure. `release_allowed` stays `false` everywhere.

## 2. Start it

```bash
cd /path/to/the/repository/root      # the round-24 refinement workspace; this release uses QUICKSTART.md
uv sync --locked

# Merged local demo: API + frontend on one origin, embedded worker (current preview)
uv run python tools/serve_demo.py --port 8000
#   http://127.0.0.1:8000/  → /dossier/   (demo mode, Scenario A already applied + evaluated)
#   API under /v1 with Authorization: Bearer demo:<principal_id>

# API only, workspace mode, separate worker
uv run uvicorn mortgage.api.app:app --host 127.0.0.1 --port 8000
uv run python -m mortgage.worker.main
```

The preview running from this tree is `http://127.0.0.1:8000/` (listener PID 49052, log `var/frontend-serve.log`).
`/healthz` → 200, `/` → 307 to `/dossier/`, `/v1/loans/loan-demo-001` → version 2,
`readiness: HELD`, `readiness_reason: BLOCKING_FINDINGS` (a *derived* hold: the TRID cure, not an intake hold).

## 3. Environment

| Variable | Default here | Notes |
|---|---|---|
| `DATABASE_URL` | `sqlite:///var/mortgage.db` | SQLite or PostgreSQL (`postgresql+psycopg://`). |
| `ARTIFACT_DIR` | `var/artifacts` | Content-addressed store; `ARTIFACT_STORE=s3://bucket/prefix` switches to S3. |
| `DEMO_MODE` | `true` | `false` = workspace mode: cookie sessions, real invitations, no demo tokens. |
| `VIEW_URL_SECRET` | random per process | Set it to keep evidence view links valid across restarts. |
| `APP_ENV` | `local` | `production` requires HTTPS origins and rejects loopback defaults. |
| `PUBLIC_ORIGIN`, `TITLE_ORIGIN`, `INSURANCE_ORIGIN`, `CORS_ORIGINS`, `TRUSTED_HOSTS` | unset | Exact origins for CORS/CSRF and the two counterparty sites. |
| `RATE_LIMIT_PER_MINUTE`, `SESSIONS_PER_HOUR`, `MAX_*_PER_TENANT` | defaults | Per-principal and per-session caps. |

## 4. Synthetic database initialization

```bash
# demo mode: migrations + identities + rule pack + 4 fixture loans
uv run python -m mortgage.seed

# workspace mode (one organization)
uv run python -m mortgage.organizations init "Synthetic closing office"      # prints tenant_id
uv run python -m mortgage.organizations bootstrap-admin <tenant_id> admin "Synthetic Administrator"
#   redeem the printed invitation: POST /v1/invitations/accept
```

Migrations are idempotent and recorded in `schema_migrations`. This candidate adds `0015_disclosure_hold_derived`
(`.sqlite.sql` / `.postgres.sql`); it only rewrites readiness rows whose reason is the old persisted hold.

## 5. Contract

```bash
uv run python tools/export_openapi.py            # regenerate docs/openapi.json + docs/openapi-workspace.json
uv run python tools/export_openapi.py --check    # exit 1 if committed exports are stale (they are not)
uv run python tools/round5_contract_check.py --baseline evidence/baseline-openapi-workspace.json \
     --out /tmp/ws.json --report /tmp/report.json
uv run python tools/round5_contract_check.py --demo --baseline evidence/baseline-openapi-demo.json \
     --out /tmp/demo.json --report /tmp/demo-report.json
```

Result: `backward_compatible: true` for both modes. One route was added since the accepted baseline
(`GET /v1/tasks/{task_id}/submissions/{submission_id}`) and one workflow property
(`disclosure_of_record_state`); nothing was removed and no input became newly required.

## 6. Disclosure authority — behavior Freebuff can rely on

Policy, stated once: **the document of record is the newest closing-disclosure upload that was not refused.**
A refused upload is not a disclosure: it cannot become the document of record, cannot supersede a younger upload,
and cannot hide an unresolved intake. A loan with no closing disclosure at all is not held.

| Sequence | Hold | `disclosure_state` | `disclosure_of_record_state` | What a client should show |
|---|---|---|---|---|
| no upload yet | no | `null` | `null` | `CLOSING_DISCLOSURE_REQUIRED` |
| `QUARANTINED` (only/first) | yes | `QUARANTINED` | `QUARANTINED` | "processing", wait (role `system`) |
| `APPLIED` | no | `APPLIED` | `APPLIED` | evaluation findings |
| `EVIDENCE_ONLY` (only) | yes | `EVIDENCE_ONLY` | `EVIDENCE_ONLY` | "manual review / re-upload" (role `closer`) |
| `REJECTED` (nothing accepted) | yes | `REJECTED` | `null` | re-upload; `disclosure_reasons` says why |
| `APPLIED` → `REJECTED` | **no** | `REJECTED` | `APPLIED` | case stays usable; refusal reason shown |
| `APPLIED` → `EVIDENCE_ONLY` | yes | `EVIDENCE_ONLY` | `EVIDENCE_ONLY` | unresolved intake still blocks |
| `APPLIED` → `EVIDENCE_ONLY` → `REJECTED` | **yes** | `REJECTED` | `EVIDENCE_ONLY` | refusal did not hide the intake |
| `APPLIED` → `QUARANTINED` → `REJECTED` | yes | `REJECTED` | `QUARANTINED` | wait for the worker (role `system`) |
| two uploads, equal timestamp | per above | highest `artifact_id` breaks the tie | same | deterministic |

A refused upload followed by an older in-flight job: the *older* upload applies (that used to be refused as
"superseded"). Pending approvals are staled when a closing disclosure is uploaded, and a later refusal does **not**
re-arm them — the proposer must propose again. Recovery is always a plain upload; there is no "clear hold" call.

Consistency is enforced by one predicate (`DISCLOSURE_HELD`, the SQL twin of `disclosure_gate`): single-loan view,
`/v1/loans?readiness=HELD`, `/v1/dashboard` totals, `/v1/approvals` (`can_decide`), `/v1/queue`, workflow stage,
evaluation (409 `REQUIRED_DISCLOSURE_UNRESOLVED`), proposal create/decide, and boarding reconciliation.

Example — held by a refusal with no document of record:

```json
{"loan_id":"loan-…","version":3,"readiness":"HELD","readiness_reason":"REQUIRED_DISCLOSURE_UNRESOLVED",
 "latest_evaluation_id":null,"allowed_actions":["UPLOAD_ARTIFACT","CREATE_TASK"],
 "blocking_reasons":[{"code":"REQUIRED_DISCLOSURE_UNRESOLVED","message":"The latest closing disclosure has not been accepted"}]}
```

with `workflow`:

```json
{"stage":"DISCLOSURE_PROCESSING_OR_REVIEW","next_action":"UPLOAD_ARTIFACT","next_action_for_role":"UPLOAD_ARTIFACT",
 "actionable_by_me":true,"responsible_role":"closer",
 "disclosure_state":"REJECTED","disclosure_of_record_state":null,
 "disclosure_reasons":["artifact refers to a different loan"]}
```

and after an accepted document exists (rejection on top):

```json
{"stage":"EXCEPTION_REVIEW","responsible_role":"closer","disclosure_state":"REJECTED",
 "disclosure_of_record_state":"APPLIED","disclosure_reasons":["artifact refers to a different loan"]}
```

## 7. Counterparty receipts — authorization and discovery

- `POST /v1/tasks/{task_id}/submissions` → `201` with `receipt_url: /v1/tasks/{task_id}/submissions/{submission_id}`.
- `GET /v1/tasks/{task_id}/submissions/{submission_id}` → the server's record: `state`, `reasons`, `fields`,
  `submitted_by`, `received_at`, `task_state`, `receipt_source: "SERVER_RECORD"`. Readable after expiry and after a
  re-login; a different counterparty, a different tenant, or a task-bound credential whose scope names another task
  gets `404` (indistinguishable from missing).
- **Discovery from a fresh browser:** `GET /v1/assigned-tasks` and `GET /v1/tasks/{task_id}` now include

```json
"submissions":[{"submission_id":"sub-…","state":"VALIDATED","reasons":[],"submitted_by":"usr-…",
  "applied_version":2,"created_at":"2026-12-05T02:25:18.059431Z",
  "receipt_url":"/v1/tasks/task-…/submissions/sub-…"}]
```

  `fields` is withheld from counterparty reads; `applied_to_version` is `null` for a task-bound credential. The
  lender's view of the same task keeps both.

## 8. Regression inventory added in Rounds 21–24

- `tests/integration/test_round21_disclosure_authority.py` (18): the seven adversarial sequences, a one-authority
  matrix over 11 intake shapes across view/filter/totals/workflow/evaluation, the persisted-hold upgrade, boarding,
  and a refused upload while an approval is pending.
- `tests/integration/test_round22_receipt_authorization.py` (3): task-bound scope vs. task id, the authorization
  matrix (other principal, other tenant, wrong association, revoked, rotated, expired, deactivated), discovery.
- `tests/integration/test_round23_persistent_state.py` (2): every record survives a restart and still answers; an
  upgraded database normalises a persisted hold and keeps its records.
- `tests/integration/test_refinement_reading.py`: the task list/resource parity check now compares `submissions`
  too.
- Full suite: 343 passed.

## 9. Limitations (not claimed)

- PostgreSQL was **not** exercised here: `psycopg` is absent and no local server or disposable container is
  available. The new migration ships a `.postgres.sql` variant but has only been proven on SQLite.
- No live-model behaviour was exercised (no authorized zero-cost route).
- Browser acceptance is Freebuff's: this handoff did not click through the dossier. The server was verified by
  HTTP (health, redirect, `/dossier/` 200, `/v1/loans/loan-demo-001`) and the preview is registered.
- Performance figures from Rounds 5–18 still stand; Rounds 21–24 did not change those paths except the batched
  read models that now select one extra column, and no benchmark was re-run.
- A refused upload staling a pending approval is deliberate and not undone; the queue reports
  `STALE_PROPOSAL` + `RECREATE_PROPOSAL`.

## 10. Rollback

1. Stop the preview/API (`kill 49052`, or stop the `serve_demo.py` process).
2. Point the frontend or database at the canonical tree (`../Verdict`) — the contract is a superset, so no client
   change is needed to go back.
3. If a database was opened by this candidate, migration `0015` is data-only: restore the row from backup to
   reinstate the old stored hold, or leave it (the canonical release reads `readiness_reason` as an opaque string).
   No table, column or index was added.
4. Delete this tree; nothing outside it was touched.
