# Round 14–17 production ledger

Updated 2026-12-05. Candidate isolated at `/lab/r14/`; nothing committed, pushed or deployed.
`release_allowed` remains `false` everywhere. All data is synthetic.

## Candidate

| Surface | URL / location |
|---|---|
| Landing (original introduction, default) | `http://127.0.0.1:8768/lab/r14/` |
| Sign in / invitation | `http://127.0.0.1:8768/lab/r14/signin.html` |
| Workspace | `http://127.0.0.1:8768/lab/r14/app.html#/overview` |
| Flagship case | `http://127.0.0.1:8768/lab/r14/app.html#/loans/loan-96999c2064d97e81/examine` |
| Counterparty receipt | `http://127.0.0.1:8768/lab/r14/app.html#/task/task-7170fb52ceed666b` |
| Frontend source | `frontend/lab/r14/` |
| Running API source | `<projects>/Verdict-backend-refinement` |
| Same-origin proxy | `tools/lab_server.py`, 8768 → API 8094 |

The original dossier remains the default introduction. Round 13 Candidate A, Candidate B and the
comparison reel stay independently reviewable and unchanged. No new cinematic alternative was added.

## Synthetic workspace

Tenant `org-e2ad7c16b0411fa8` (Atelier Synthetic Lending), created by the real invitation flow.

| Role | Subject | Name |
|---|---|---|
| Administrator | `admin-account` | Mara Voss |
| Closing specialist | `closer-r17` | Elias Ward |
| Independent approver | `approver-r17` | Nadia Fenn |
| Insurance peer | `peer-f270fd233a2f3250` | Harbor Title & Escrow |

Credentials are local only in ignored `var/r17/accounts.json`; no passphrase is recorded in this ledger
or in the repository. The workspace is SQLite at
`<projects>/Verdict-integration-backend/var/r17/workspace.db`. The accepted record was
opened by the current backend after schema migration `0015`; loan version, state digest, readiness and
audit head were unchanged by the upgrade. A pre-upgrade image is kept at
`var/r17/workspace-before-latest.db` for local recovery.

## Accepted flagship record

| Item | Value |
|---|---|
| Loan | `loan-96999c2064d97e81` / `SYN-R17-001` |
| Final version | 4 |
| Readiness | `READY_FOR_EXTERNAL_REVIEW` |
| Blocking reasons | none |
| Evaluation | `eval-3c5d78892c9025b4` |
| State digest | `sha256:52a892841c2d99bd659e00902ffb54eb328b9ca987021457ae7ba7d7281b1849` |
| Audit | `valid=true`, 16 events, head `62cb6fcba71c602f797f81331f4c5fb8aab82c7f0607258370be136e12ef8924` |
| Release | `release_allowed=false` |
| Counterparty submission | `sub-fc08e6ad248fcdb1`, state `VALIDATED`, source `SERVER_RECORD` |
| Correction proposal | `prop-140bb07356d41f59`, approved independently |
| Readiness proposal | `prop-b0a4c40ec7877d58`, approved independently |
| Audit-exercise proposal | `prop-22df570cc2ca9a68`, rejected by the independent approver as `dec-5b4b9830e94c0db2`; no figure changed |

The final state was re-read after the API restart. The receipt was re-read after the restart from a fresh
peer browser profile with no stored submission identity; it came from the server receipt route.

The case shows `CURRENTLY BLOCKING: NONE` and `OPEN, NOT BLOCKING: 2 FINDINGS` because the cure credit
covers the two tolerance failures. That distinction is deliberate: the findings remain open and their
amounts remain visible, but they no longer block readiness.

## Regression results

- Running backend (latest refinement, current source of truth):
  `PYTHONPATH=src .venv/Scripts/python.exe -m pytest -o addopts='' -q` → **343 passed** in 132.48s.
- Round 23 persistence and upgrade test: **2 passed**; the audit chain is compared to the loan's events,
  not the tenant's whole event table.
- BE-01 regression: `tests/integration/test_round13_disclosure_recovery.py` passes in that suite.
- Counterparty receipt discovery regression:
  `tests/integration/test_round16_counterparty_receipts.py::test_submitter_retrieves_the_server_record_from_a_fresh_session`
  passes. The failure that prompted it was a fresh peer list omitting submission identities.
- The accepted record was re-read from the running latest backend after the schema upgrade:
  `READY_FOR_EXTERNAL_REVIEW`, `release_allowed=false`, version 4, same state digest, `next_action=null`,
  audit `valid=true` with 16 loan events. The peer receipt still reads from the server record.
- Disclosure upload/reconcile regression exercised in the browser on `SYN-R17-002` and `SYN-R17-003`:
  after processing, the case reloads before the next action, so the write carries the current
  `expected_version`; no 409 and no stale-version error. The server auto-reconciles an accepted upload,
  so the status now offers **Open the examination** rather than a second reconcile call that would 409.

## Browser acceptance

Captured at 1440×900, 1280×800, 768×1024 and 390×844 in `var/r17/screens/`:

- `r17-<width>-landing.png`, `r17-<width>-signin.png`, `r17-<width>-overview.png`,
  `r17-<width>-examination.png`, `r17-<width>-correction.png`, `r17-<width>-receipt.png`. The full set
  was recaptured on the final build after the rejected proposal, action gate and request-copy changes.
- `r17-1440-signin-errors.png`: all three field errors, `aria-invalid` on each control, focus moved to
  the first invalid field.
- `20-upload-evaluated-status.png`: accepted upload, server reconciliation already present, current
  examination link.
- `18-peer-receipt-after-restart.png`: fresh-session server receipt after the API restart.
- `25-latest-backend-examination-1440.png` and `26-latest-backend-receipt-1440.png`: the accepted
  record and receipt read through the latest backend before it was moved to the stable port.
- `27-stable-latest-examination-1440.png`: final 1440 examination through `127.0.0.1:8768`; the
  inspector has zero action buttons and the case is `READY_FOR_EXTERNAL_REVIEW`.
- `28-stable-latest-receipt-390.png`: final 390 receipt with the current request copy and no page overflow.
- `29-actionable-held-1440.png` and `30-actionable-held-full.png`: held `SYN-R17-002` with a positive
  workflow action. The banner and the inspector both offer **Request evidence**; the final ready case
  has no action controls. `31-request-evidence-dialog-1440.png` shows that control opening the
  request dialog. No write was submitted.
- Earlier flow evidence: `01`–`15` in the same directory, including the invitation, loan creation,
  reconciliation, evidence request, correction preview/submission and both approvals.

No page-level horizontal overflow was measured at any of the four widths for landing, sign-in or the
workspace; the mobile tabs scroll inside their own strip. Sign-in was exercised by keyboard: Tab order
reaches the skip link, brand, tabs, fields and submit button; Enter submits from the passphrase field.
The sheet/form controls keep the existing focus management; no screen-reader session was run.

## Backend deltas in the running candidate

The running candidate now uses the latest refinement tree. The Round 17 changes are retained there:

1. `src/mortgage/services/queries.py`: `/v1/assigned-tasks` uses the generic `submission_views`
   projection, so a fresh counterparty browser can discover each task's submission ID and state and
   read its server receipt. This is the Round 22 generic solution; the older task-scoped workaround is
   not needed.
2. `src/mortgage/policy/firewall.py`: the independent approver role has `task.read_any`, so the approval
   brief can read the case's scoped counterparty request and validated submission. The permission is
   scoped by the loan read; it does not grant organization or decision access beyond the existing role.
3. `tests/integration/test_round16_counterparty_receipts.py`: the fresh-session regression, now part of
   the 343-test green suite.
4. `db/migrations/0015_disclosure_hold_derived.{sqlite,postgres}.sql` (Round 21/23): normalises a
   persisted disclosure hold without rewriting immutable versions. It was applied to the accepted
   record; the record's identity and state digest did not change.

## Changed-file inventory

Frontend (new candidate directory `frontend/lab/r14/`):

- `index.html`, `landing.css`, `landing.js`, `media/` — original introduction kept as default; Round 13
  archive links now carry `?candidate=a` and `?candidate=b`, so each candidate opens independently.
- `signin.html`, `access.css`, `auth.js` — sign-in, invitation, error/focus handling.
- `app.html`, `product.css` — workspace shell and instrument presentation.
- `samples/closing_disclosure.json` — synthetic upload sample.
- `shared/ws/core.js` — `taskReceipt()` server read; no sessionStorage receipt.
- `shared/ws/guidance.js` — stage copy, next action and journey; `actionable` follows the workflow's
  resolved next action, not only `next_action`.
- `shared/ws/screens/investigation.js` — one `caseActions()` gate derived from `loan.workflow` for every
  action control; the banner and inspector use the same ready-action label; journey/next-step, finding
  groups, provenance, correction brief/review, upload reload and evaluated-status handling.
- `shared/ws/screens/tasks.js` — server-backed peer receipt from the task's own submission identities,
  state-aware peer copy.
- `shared/ws/screens/overview.js` — admin first-run and role-aware empty states.
- `shared/ws/screens/approvals.js` — financial brief and decision consequences.
- `shared/ws/screens/settings.js` — invitation result fallback.
- `shared/ws/instrument.css`, `ledger.css`, `ws.css` — inherited accepted workspace styles; product
  overrides live in `product.css`.
- `shared/ws/screens/activity.js` — task labels reflect the validated state.

The accepted `frontend/lab/r7` and `r10` trees are not edited by this candidate.

Backend (running latest refinement):

- `src/mortgage/services/queries.py` — generic submission views.
- `src/mortgage/policy/firewall.py` — approver `task.read_any`.
- `tests/integration/test_round16_counterparty_receipts.py` — fresh-session receipt regression.
- `db/migrations/0015_disclosure_hold_derived.*` — disclosure-hold normalisation used by the accepted record.

Evidence and local-only artifacts are under ignored `var/r17/`; no credentials or database are in the
repository.

## Integration instructions

1. Serve `frontend/lab/r14/` and the API from the same origin; keep `/v1` same-origin. The included
   `tools/lab_server.py` proxies `/v1` to 8094 for local use.
2. Start the API from `<projects>/Verdict-backend-refinement`:
   `PYTHONPATH=src APP_ENV=local DEMO_MODE=false STATIC_DEMO_TOKENS=false EMBED_WORKER=true DATABASE_URL=sqlite:///<projects>/Verdict-integration-backend/var/r17/workspace.db ARTIFACT_DIR=<projects>/Verdict-integration-backend/var/r17/artifacts .venv/Scripts/python.exe -m uvicorn mortgage.api.app:app --host 127.0.0.1 --port 8094`.
3. Start the same-origin proxy from the repository root with `VERDICT_API_PORT=8094 python tools/lab_server.py --port 8768`.
4. On a database copied from the accepted snapshot, the backend applies migration `0015`; this preserves
   immutable versions and the loan state digest. Do not point the migration at a shared production
   database without the normal backup/approval process.
5. Browser mutations require the same-origin cookie session and `X-Verdict-Request: 1`; the proxy and
   the r14 client already do this. Do not copy session or receipt content into browser storage.

## Unresolved limits

- No commit, push, deployment, public HTTPS host, PostgreSQL run or real borrower data.
- The running backend is the latest refinement tree with its 343-test suite green; the pre-upgrade
  database image is local only and is not part of the repository.
- At 390px the examination tab strip scrolls horizontally inside its own region; it does not overflow
  the page, but there is no visible scroll affordance beyond the clipped tab.
- The peer receipt is server-backed and survives restart; PDF OCR, arbitrary lender PDFs, regulated
  delivery, funding and payments remain out of scope.
- Visual evidence is browser screenshots, not a screen-reader or full WCAG audit.
- Design debt remains: `shared/ws/screens/investigation.js` is a large screen module, and task/receipt
  presentation helpers are duplicated across `tasks.js`, `activity.js` and `investigation.js`. No
  correctness failure was observed, but the duplication should be consolidated before the next round.
