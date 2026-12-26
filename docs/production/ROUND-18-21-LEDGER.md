# Round 18–21 production ledger

Updated 2026-12-05. Isolated candidate at `/lab/r18/`; nothing committed, pushed or deployed.
`release_allowed` remains `false` on every record. All data is synthetic.

## Candidate

| Surface | Location |
|---|---|
| Landing, original introduction kept as default | `http://127.0.0.1:8768/lab/r18/` |
| Sign in / invitation | `http://127.0.0.1:8768/lab/r18/signin.html` |
| Workspace | `http://127.0.0.1:8768/lab/r18/app.html#/overview` |
| Accepted flagship examination | `http://127.0.0.1:8768/lab/r18/app.html#/loans/loan-96999c2064d97e81/examine` |
| Integrated journey case | `http://127.0.0.1:8768/lab/r18/app.html#/loans/loan-aff2e88e8a56f13f/examine` |
| Counterparty receipt | `http://127.0.0.1:8768/lab/r18/app.html#/task/task-74dd995939a141dc` |
| Frontend source | `frontend/lab/r18/` |
| Running API | `<projects>/Verdict-backend-refinement` on 8094 |
| Same-origin proxy | `tools/lab_server.py`, 8768 → 8094 |

The original dossier remains the default introduction. Round 13 Candidate A, Candidate B and the
comparison reel remain independently reviewable and unchanged. No new cinematic alternative was added.

## What changed

The accepted r14 frontend was copied once to `frontend/lab/r18/`; r14 and the r7/r10 trees were not
edited. The workspace shell, API client, authorization model, workflow contract and cinematic
introduction are the r14 ones.

- `ops.css` — the operational composition. A compact summary band, one native disclosure for the
  journey/release details, a compact tab strip, and the three-pane desktop examination above 1400 px.
- `shared/ws/screens/investigation-exam.js` (288 lines), `investigation-record.js` (240 lines) and
  `investigation-frame.js` (111 lines) — the pure examination, record-tab and case-frame renderers,
  extracted from the former 1,039-line screen. `investigation.js` is 421 lines and keeps state,
  routing and event/write wiring. No framework or generic abstraction was added.
- `shared/ws/screens/investigation-summary.js` — extracted case identity, five financial figures, the
  single action vocabulary and the operational frame. This keeps the summary out of the examination
  panels.
- `shared/ws/presentation.js` — one `taskName`, one request label/phrase pair, one `receiptMarkup` and
  one action-label map, now used by investigation, tasks and activity. The duplicated local
  implementations were removed.
- The examination renderers add LE/CD revision labels, an expandable server-composition disclosure,
  a mobile finding switcher and a mobile evidence/calculation sheet. TRID_TEN and TRID_CURE now render
  their server arithmetic instead of an empty fee table. FINANCE_CHARGE prose is formatted rather
  than showing raw minor units.
- The held-case reason is built from one finding plus its remaining count; the previous sentence
  concatenated every blocking headline and could end without punctuation. The held case now renders
  instead of failing on an undefined loan argument in `findingHeadline`.
- `shared/ws/core.js` — `sheet()` supports a single-button read-only dialog for the mobile evidence
  sheet, with focus returned to the opening control.
- The compact action is driven by `loan.workflow`: a ready case has no action control; held
  `SYN-R17-002` shows **Request evidence** in the summary and the inspector.

### Measured examination position

Viewport heights were 900, 800, 1024 and 844. `examTop` is the top of the examination panel; the
tabs are above it. All measurements were taken through the running browser against the accepted
`loan-96999c2064d97e81`.

| Width | Examination top | Tabs top | Page overflow | Tab-strip overflow |
|---:|---:|---:|---:|---:|
| 1440 | 263 px | 214 px | 0 | 0 |
| 1280 | 309 px | 260 px | 0 | 0 |
| 768 | 389 px | 335 px | 0 | 0 |
| 390 | 416 px | 347 px | 0 | 81–112 px (inside strip) |

The held case (`SYN-R17-002`) has a two-line reason: its examination starts at 288 px at 1440 and
414 px at 768. The ready case above is the accept reference.
At 1301–1400 px the table takes the full width and the inspector follows below it; the three-pane
fixed viewport starts at 1401 px.

The 2026-12-05 before set is `var/r17/screens/r17-<width>-*.png`; the after set is
`var/r17/screens/r18-<width>-*.png` at the same four widths.

## Desktop and mobile interaction

- **Summary hierarchy.** Identity, readiness, a one-sentence reason, required cure, credit, shortfall,
  finance-charge movement and APR are in one band. The workflow stage, next action and the one action
  control sit beside them. The complete journey, release status and version/identifier chain are one
  native `<details>` disclosure labelled **Case state**.
- **Examination.** Above 1400 px the three panes fit the viewport and scroll independently: the
  finding index, the comparison table and the selected finding's evidence/calculation inspector keep
  their own positions. Fee rows belonging to the selected comparison are the only rows shown. The
  LE/CD headings carry actual revision numbers from the snapshot; at 1280 the table takes the full
  width and the inspector follows below it. A **Scroll ↕** marker appears only when a pane actually
  overflows.
- **Current vs historical.** Findings are grouped as currently blocking, open but not blocking, and
  clear on this version; historical rows say **Closed · kept in the record** and remain inspectable.
- **Selection.** A finding selection updates the scrub, the index, the table and the inspector. On
  mobile the handoff scrolls the examination into view only when the reader changed finding; it
  respects `prefers-reduced-motion`.
- **Evidence without losing context.** The desktop inspector is persistent. At 390 px the
  **Evidence & calculation** control opens a read-only sheet with the same provenance fields and the
  expandable server-composition table; closing returns focus to the control.
- **Correction preview.** The existing preview sheet shows server-authored before/after operations,
  required cure, shortfall, evaluation and version before the proposal is submitted.
- **Mobile priority.** For held cases the blocking reason and **Request evidence** are above the
  financial strip and the examination. For ready cases the result and financial strip are above the
  examination. The full finding list follows the evidence; the compact switcher is the immediate
  navigation. Tables become labelled records with right-aligned values; the tab strip and five-figure
  strip scroll inside their own regions, with a visible **Swipe tabs →** cue below 620 px.
- **Touch and focus.** Primary controls are at least 44 px high on mobile; tab targets are 44 px;
  the mobile evidence sheet traps focus and Escape/Close restore it. No ornamental animation was
  added; transitions communicate selection or state change and are disabled for reduced motion.

## Integrated browser journey

A fresh journey was run through the browser on the r18 candidate:

1. **Fresh administrator and staff onboarding.** `admin-account` invited `admin-r18` (Iris Vale,
   Administrator). The invitation was accepted in a fresh browser profile. Iris then invited
   `closer-r18` (Synthetic Closer, Closing specialist), also accepted in a fresh profile. The two
   original organisation accounts and the original staff record remain in place.
2. **Loan creation and intake.** Elias Ward created `SYN-R18-001` / `loan-aff2e88e8a56f13f` at
   version 1 with the Loan Estimate terms. The Documents tab loaded the synthetic Closing Disclosure;
   the server processed it and reconciled version 2.
3. **Evidence request and counterparty submission.** The header requested an insurance binder
   (`task-74dd995939a141dc`); a fresh counterparty enrolled with the one-use code and submitted
   `sub-bfa626fe58c1f70a`. That submission recorded coverage below the required amount, so the hazard
   finding correctly failed. A second request (`task-6c5df84590ab2856`) was enrolled to
   `peer-07827f1490ce3d77`; that counterparty submitted `sub-623345b90abc3c06` with sufficient
   coverage, and the server moved the case to version 4 with the hazard finding cleared.
4. **Fresh-browser receipt discovery.** A separate profile signed in as the first counterparty and
   opened the task route with no session storage or local storage; it read
   `sub-bfa626fe58c1f70a` from the server receipt record.
5. **Correction and independent approval.** Elias prepared the server's two correction operations
   (cure credit `$2,105.50`; disclosed terms to the reconciled values). `prop-aa7405025806c1c6` was
   approved by Nadia Fenn, producing version 5 and `REVIEW_READY`.
6. **Rejected proposal.** Elias proposed readiness; Nadia rejected `prop-bcad3ae37005f4e0` with
   reason code `EVIDENCE_INSUFFICIENT`. No figure changed. Elias re-proposed; `prop-d0b130f624cf77fc`
   was approved, producing `READY_FOR_EXTERNAL_REVIEW`.
7. **Final state.** Version 5; state digest
   `sha256:8afb648b54b5983a4d6336964a83552089442f987ff92120169b07b878b5b436`; no blockers;
   `release_allowed=false`. Audit verification returned `valid=true`, 21 events, head
   `a3929176f08969df34fe8ed55d52a0df5f95dae6019b9a64a4fa7c7b349365e5`.
8. **Restart persistence.** The 8094 API process was stopped and restarted against the same SQLite
   workspace. The case re-read at the same version, readiness and digest. A fresh browser read the
   counterparty receipt again from the server record after the restart.

The accepted `SYN-R17-001` record was also re-read at r18: version 4,
`READY_FOR_EXTERNAL_REVIEW`, same digest and audit chain, no action control, `release_allowed=false`.
Its peer receipt remains server-backed.

## Evidence

Before and after screenshots are in `var/r17/screens/`:

- `r17-<1440|1280|768|390>-{landing,signin,overview,examination,correction,receipt}.png` — accepted
  Round 17 before set.
- `r18-<1440|1280|768|390>-{landing,signin,overview,examination,correction,receipt}.png` — this
  candidate.
- `r18-1440-request-sheet.png` — request dialog opened from the held header; no write submitted.
- `r18-390-evidence-sheet.png` — mobile read-only evidence sheet.
- `r18-1440-correction-preview.png` and `r18-1440-correction-submitted.png` — server correction
  operations and the proposal state.
- `r18-1440-approval-review.png`, `r18-1440-approval-decided.png`, `r18-1440-rejected.png` —
  independent review, approval and rejection records.
- `r18-1440-journey-exam.png` — new `SYN-R18-001` held at version 2 after reconciliation.
- `r18-1440-request-created.png`, `r18-1440-peer-receipt.png`, `r18-1440-peer-fresh.png`,
  `r18-1440-peer-after-restart.png` — one-use code, validated receipt, fresh browser record, restart
  record.
- `r18-1440-admin-invite.png`, `r18-1440-admin-enrolled.png`, `r18-1440-staff-enrolled.png` —
  administrator and staff onboarding.
- `var/r17/r18-width-report.json` — measured widths, overflow and tab overflow.

The widths were exercised through `var/r17/r18_shots.mjs`. The mobile/tablet measurements were
re-taken after the final finding-switcher and table-width corrections.

## Checks

- JavaScript syntax checked with `node --check` for the touched modules.
- The browser console had no exceptions or `console.error` entries on the examined routes, and no
  page-level horizontal overflow was measured at any accepted width.
- The API was restarted and the new and accepted records re-read after restart.
- `tests/integration/test_round13_disclosure_recovery.py` → **4 passed** in 6.61s. This is the
  rejected-disclosure recovery regression; it was run against the frozen backend and did not modify
  the running workspace.
- Backend was not modified. Its reported suite remains the Round 24 frozen result (343 passing tests).

## Changed-file inventory

New candidate directory:

- `frontend/lab/r18/app.html` — loads `ops.css`.
- `frontend/lab/r18/ops.css` — operational layout, typography, mobile table/scroll/sheet rules.
- `frontend/lab/r18/shared/ws/presentation.js` — shared task/receipt presentation.
- `frontend/lab/r18/shared/ws/screens/investigation-summary.js` — action control and summary content.
- `frontend/lab/r18/shared/ws/screens/investigation-frame.js` — case frame, journey disclosure and tabs.
- `frontend/lab/r18/shared/ws/screens/investigation-exam.js` — finding index, comparison, aggregate/cure/
  regulatory panels, evidence, calculation and inspector.
- `frontend/lab/r18/shared/ws/screens/investigation-record.js` — documents, requests, correction and history.
- `frontend/lab/r18/shared/ws/screens/investigation.js` — 421-line state/routing/wiring owner; consumes
  the extracted renderers and shared helpers.
- `frontend/lab/r18/shared/ws/screens/tasks.js`, `activity.js` — consume shared presentation helpers.
- `frontend/lab/r18/shared/ws/core.js` — single-button sheet support.
- The remaining r18 files are the accepted r14 shell, styles and screens, copied unchanged except
  where the shared-helper imports required it.

No commit, push, deployment, public HTTPS host, PostgreSQL run or real borrower data was produced.

## Remaining limits

- At 1280 px the comparison gets the full width and the evidence inspector moves below the table
  rather than clipping the Tolerance column. It remains persistent at 1440 px.
- On mobile the full grouped finding index follows the evidence; the compact switcher above the
  examination is the immediate navigation. The complete history stays available below.
- Browser evidence is not a screen-reader session or a full WCAG audit. PDF OCR, arbitrary lender
  PDFs, regulated delivery, funding and payments remain out of scope.
- Backend files were not edited. The running backend is the frozen Round 24 refinement tree; its
  full 343-test suite was not re-run in this round. The disclosure-recovery regression file was run
  separately (4 passed), alongside the browser journey and audit verification.

## Backend integration reliability findings (follow-up pass)

Applied after the independent workspace review. Backend untouched; no document validation was relaxed
and no frontend workaround was added for the intermittent disclosure rejection.

| # | Finding | Change | Evidence |
|---|---------|--------|----------|
| 1 | `Authorization: Bearer null` on cookie sessions | `frontend/workspace/js/api.js` `stream()` adds `Authorization` only when a token exists and sends `credentials: "same-origin"` otherwise | `tests/js/api_stream_auth.test.mjs` (2 tests) |
| 2 | `allowed_actions` is permissions, not a recommendation | r18 cursor already derived every control from `workflow.next_action` + `actionable_by_me`; removed the `item.kind` fallbacks that could name a step from a permission-less field (`overview.js`, `tasks.js`) | rendered action vs `/v1/loans/{id}.workflow` |
| 3 | `next_action: null` + `responsible_role: "none"` | `nextActionView` gains `owner`/`assigned`; no owner is invented, "No further action is assigned" replaces `Waiting on Closer` (`investigation-summary.js`, `investigation-frame.js`, r14 `guidance.js`/`investigation.js`) | module-level assertions + rendered case header |
| 4 | `disclosure_state` vs `disclosure_of_record_state` | new `disclosureGate()`: `held` comes from the server (`readiness: "HELD"`), `record` prefers `disclosure_of_record_state`; a refused attempt on a case with an applied record reads "Closing Disclosure on record · last upload refused", never "Intake refused" | module assertions (refused/no hold, held/no record, record wins); both synthetic cases report `disclosure_of_record_state: APPLIED` |
| 5 | Separate cure figures | r18 examination cure panel now shows Required cure, Credit recorded and Outstanding shortfall as three rows; summary/record already separate | rendered `.ops-figure` labels and the cure panel |
| 6 | Acceptance harness reuse | reviewed `Verdict-integrated/tools/acceptance/journey.py`; adopted its assertion shape — server facts read from `/v1/loans/{id}` and `workflow.disclosure_of_record_state`, viewports 1440/1280/768/390 — instead of importing it (Playwright is not a dependency of this tree and the DOM differs) | `var/r17/r18-findings.mjs` (ignored) |
| 7 | Intermittent disclosure rejection | no compensating change | — |

Checks run: `node --check` on every touched module, `tests/js/*.test.mjs` each pass individually
(the directory form `node --test tests/js/` fails to resolve on Node 22.23.5 — pre-existing), 24
browser assertions across the ready, journey and held cases at 1440×900, r14 re-checked for the same
header/journey/labels. Not run: the full 343-test backend suite; a real refused-upload-with-valid-record
case does not exist in the local database, so finding 4's branch is covered by module assertions only.
