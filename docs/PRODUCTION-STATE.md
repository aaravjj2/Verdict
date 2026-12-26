# Production State

One authoritative development branch: `main`. This file records the verified state of the
unified product so later sessions do not re-litigate consolidation or repeat verification.

## Cognizant Open Agentic Web Phase One · 2026-12-19 (local commit, not pushed)

* **Base commit** `5616ce237aca23d04e5c615ff8f8b0b737c5ce0f`; pinned Cognizant upstream
  `https://github.com/cognizant-ai-labs/agentic-web` at `b33d11b22326668f030ab7496083980b0b6fc5db`.
  Fresh baseline: Python **534 passed** (2 warnings, 325.26 s), JavaScript **70 passed**; CI run
  `50442539198` (for `5616ce2`) passed all 5 jobs.
* **Added** public read-only closing desk at `/agent/` (`frontend/agent/`): manifest, HOCON → resolved
  network (`verdict_closing_desk`, three authored agents + six generated `website_*` toolbox agents),
  discovery/bridge files, unchanged pinned runtime copy, `site-actions.js`, BYOK settings, favicon.
  FastAPI `src/mortgage/api/public_site.py` exposes GET-only `/v1/public/cases`,
  `/v1/public/capabilities`, `/v1/public/cases/{case_ref}/{capability}` for the six read capabilities
  (case status, evidence findings, outstanding evidence requirements, tolerance findings explanation,
  audit summary, review/authorization status). Only the synthetic demo tenant (`synthetic_demo_manifest`
  tenant or `tenant-demo`) is exposed; showcase/workspace tenants and non-`SYN-` refs are refused; every
  payload carries `release_allowed: false`; no writes, approvals, partner calls or server-side model.
* **Verified after changes**: official checker (`check_site.mjs http://127.0.0.1:8100/agent/ --local-site
  --json --chrome "$HOME/chrome-libs/chrome" --timeout 8000`) **PASS** — 28 checks, 25 PASS, 1 WARN
  (`site.https` loopback), 2 INFO (`page.model` skipped: `CONFORMANCE_OTARI_API_KEY` not set;
  `page.asks`: no irreversible action), 0 FAIL. Focused Python 55 passed (public site + operations +
  agent security + synthetic demo); JavaScript 75 passed (70 + 5 new); OpenAPI exports match; network
  build `--check` clean. Real-browser walkthrough (Playwright, Chromium 161): 5 screenshots,
  `walkthrough.webm`, `walkthrough.json` with 17 browser GET reads across all six capabilities; the
  walkthrough used the deterministic scripted test router (not a model) because no provider key exists.
* **Evidence**: `evidence/cognizant-phase1/` (baseline, final checker JSON, public API samples,
  walkthrough, `verification.json`). **Detail + handoff**: [`docs/COGNIZANT-PHASE-ONE.md`](COGNIZANT-PHASE-ONE.md).
  **Next step:** push the local `main` commit, then set `CONFORMANCE_OTARI_API_KEY` and rerun the
  checker to turn `page.model` into PASS. No 3D/landing changes.

## Canonical checkout consolidation · 2026-12-12

* **Permanent canonical checkout**: `<projects>\Verdict` on `main` (released from `gentle-engine` without deleting any worktree).
* **Published baseline**: `76ea74b3714abc413379d7cff52f04b994b5f6e0`. [GitHub CI run `48988107201`](https://github.com/aaravjj2/Verdict/actions/runs/48988107201) passed all 5 jobs (`python-sqlite`, `python-postgres`, `javascript`, `docker`, `showcase`).
* **Environment & runtime**: existing `.venv` at `<projects>\Verdict\.venv` resolves `mortgage` directly from this checkout (SQLAlchemy `2.1.9`). Ignored `keys.env` and `var/` (`astra-integrated`, `astra-journey`, `astra-v4`, `demo`, `journey`, `mobile`, `v5-release`) were copied from `gentle-engine` without overwriting destination config or displaying secrets. `http://127.0.0.1:8179` (`var/v5-release`) is running from the canonical directory; `/dossier/` → `/signin.html` → `/app.html` verified `SYN-DEMO-0001` at `v4` (`READY_FOR_EXTERNAL_REVIEW`, `$615.00` cured, `$0.00` shortfall, `$0.00` understatement, `7.1288%` APR, 25 audit events, 0 console errors, 0 overflow).
* **Legacy `/workspace/` interface**: `/app.html` is the primary operational workspace. Do **not** redirect `/workspace/` blindly yet — it is still referenced by `frontend/dossier/src/main.js`, 3 integration tests (`test_agent_security.py`, `test_m6_remediation.py`, `test_operations.py`), and 9 scripts in `tools/`.
* **Preserved worktrees (none removed)**:
  * `gentle-engine` (detached at `76ea74b`, 0 active processes): eligible for retirement after owner sign-off.
  * `verdict-v3` (`codex/verdict-v3`, clean, 0 ahead): eligible for retirement after owner sign-off.
  * `evidence-review-product` (`work/evidence-review-product`, uncommitted `verify.js` already superseded on `main` via `bff57df`; patch backed up): eligible for retirement after owner review.
  * `happy-island` (detached `8656b39`, untracked `.agents/showcase.secret`, `.agents/tunnel.url`, and `var/showcase`; `.agents/` backed up): preserve until owner reviews showcase data.

## V5.1 QA cycle · 2026-12-12 (branch `qa/continuous-loop`, base `76ea74b`)

Build → review → test → fix loop run in the `gentle-engine` worktree; the canonical checkout and
the V5.1 demo on `:8100` were untouched. Findings only, no release decision changed;
`release_allowed=false` everywhere.

* **HIGH, fixed — blank-form row numbers parsed as money.** `standard_disclosure.py` kept the `$`
  optional inside `_extract_projected_payments`, so a form row number (`03`, `09`, `01`) was stored
  as `$3.00`/`$9.00`/`$1.00` (PI=300, MI=123456, ESC=20613 on a real blank form). The leading amount
  now requires `$`; continuation rows keep accepting `+ 206.13`. Regression:
  `tests/unit/test_projected_payments.py` (fails before the fix, passes after).
* **HIGH, fixed — duplicate `Request evidence` control.** `investigation-exam.js` rendered the
  button whenever `actions.request` was true while the requests tab suppressed its own copy. Both
  screens now share `headerRequestControl()` in `guidance.js`, which follows the action the header
  actually resolves (`next_action` wins over `next_action_for_role`) and requires
  `actionable_by_me`. Regression: `tests/js/request_control_uniqueness.test.mjs` (4 tests; two
  mutants — dropping the actionable check and dropping the panel guard — each fail it).
* **HIGH, fixed — blocker sentence claimed a count it did not enumerate.** The header read
  "5 blocking findings:" and then named three causes, one of which (insurance binder) was not
  necessarily a blocker. It now names each actual blocker once and says "Blocking findings include:"
  when the list is capped. Regression: `tests/js/blocker_sentence.test.mjs` (3 tests; restoring the
  bare count fails it). Rendered check at 1440×900 and 390×844:
  "Blocking findings include: $615.00 credit still due, $495.00 finance charge understated
  (separate), insurance binder missing."
* **Disproved reviewer claim — case-steps overflow at 390px.** Measured in a real render:
  `navScroll 354 = navClient 354`, columns `[118,118,118]`, `overflow:false`. No defect.
* **Corrected gate counts.** The V5 note below records 488/54; the suite as it stands is
  **495 passed, 1 skipped, 0 failed** (727.98 s, `--junitxml`) and **61 JS passed**.
  `tools/export_openapi.py --check` matches. The extra tests are the three regression files above.
* **Reviewer permissions.** All three reviewer agents denied `shell`, and the pytest allow-pattern
  never matched the real invocation, so reviewers could not run any command. Patterns are now
  substring globs (`*python*pytest*`, `*node*--test*`, `*git diff*`), verified by having a reviewer
  execute five commands end-to-end.
* **HIGH, fixed — counterparty `instructions` leaked and were keyed on `kind` (privacy #4, #5).**
  `format_task` redacted the lender's note only when `origin_run_id` was set, so every invitation
  issued through `/v1/loans/{id}/counterparty-invitations` (that route sends no origin) reached the
  counterparty verbatim; the replacement sentence was then chosen from the task `kind`. Redaction is
  now unconditional on `peer`, and the sentence is derived from `permitted_fields` alone, with `kind`
  not consulted even as a fallback noun. A decoded non-list scope (`{"…": true}`, `"x"`, `null`, `42`)
  is normalised to `[]` so the inbox never receives a value it calls list methods on, and a malformed
  column degrades one row instead of 500-ing the peer's queue. Regression:
  `tests/integration/test_task_peer_instructions.py` + `tests/unit/test_request_privacy.py`.
* **HIGH, fixed — a revoked request stayed enumerable in an organization-level peer's inbox.**
  `queries.assigned_tasks` filtered on tenant/kind/assignee but never on `access_revoked_at`, while
  `peer_may_access` refuses revoked tasks on every other peer read, so `GET /v1/tasks/{id}` returned
  404 for a withdrawn request that `GET /v1/assigned-tasks` still listed with its submissions. The
  inbox predicate now carries `t.access_revoked_at IS NULL`.
* **MEDIUM, fixed — internal loan revisions reached the counterparty.** `submission_views` emitted
  `applied_version` to peers and `_task_views` added `expected_version` to every list entry, defeating
  the withholding that `submission_receipt` and `submit` already apply. Both are now lender-only.
* **Mutation proof.** Four mutants, one per fix: no inbox revocation filter, `applied_version` to
  peers, `expected_version` to peers, and raw non-list scope — `4 killed, 0 survived`, source restored
  and hash-verified (`var/qa-cycle/mutate_round5.py`). An earlier run had the third mutant survive,
  which is how the missing org-level list test was found.
* **Corrected gate counts.** The V5 note below records 488/54 and this cycle's first note 495/61; the
  suite as it stands is **516 passed, 1 skipped, 0 failed** (`var/qa-cycle/junit-full-round5.xml`) and
  **61 JS passed**, with the targeted privacy/revocation set at **35 passed**
  (`var/qa-cycle/junit-targeted5.xml`). `git diff --check` clean.
* **Open, not fixed (reported, below the high bar).**
  `peer_instructions` reads `permitted_fields_json` while `_schema_check` enforces
  `PERMITTED_FIELDS[kind]`, so a hand-narrowed scope can describe less than the validator accepts.
  Every API-created row writes the full kind scope, so this needs out-of-band edits to reach; widening
  enforcement to the stored column would let a hand-edited row accept fields the kind's semantics do
  not support, so it is reported rather than re-plumbed. `test_scenario_helpers.py` is proven to fail
  without the `_delta_pp` guard, but the narrowed `except` cannot be distinguished from a blanket
  `except Exception` by any input the public function can receive (no non-numeric reaching `Decimal`
  is raise-free), so that over-broadening is reported rather than tested.
* **Independent review (two read-only reviewers, `deny edit *` and `deny shell *`).** Both confirmed
  #4, #5, the revoked-inbox listing and the version withholding as closed, and found no path that
  bypasses the peer projection, no peer-visible lender field, and no loosened assertion. They raised
  two points that are recorded rather than fixed:
  * **MEDIUM, open — `requested_fee_key` is hidden from an organization-level title peer.**
    `format_task` emits it only when `restricted or not peer` (`tasks.py:154`), so a `title_peer`
    membership without `task_scope_id` never sees the fee key on a `TITLE_FEE_REVISION`, while
    `submit` requires it to equal the stored key exactly (`tasks.py:405-406`). The more restricted
    task-bound credential does receive it, so the asymmetry is real. Fixing it means either showing
    the key to that peer or removing the requirement that it echo it back — a behaviour change that
    `tests/integration/test_scenarios.py:153` pins in the opposite direction — so it needs a product
    decision, not a privacy patch. Reverted after the attempt failed that test.
  * **LOW, latent — the sentence source and the validator source differ.** Already recorded above:
    unchanged reasoning, now independently confirmed as unreachable through the API because `kind`
    is write-once and the column is only ever written from `PERMITTED_FIELDS[kind]`.
* **Two-role browser evidence.** A synthetic demo was reseeded into its own database
  (`var/qa-cycle/privacy-demo`, port 8130) so the V5.1 demo on `:8100` and its database were never
  touched. The probe signs in the closer (Casey Closer) and the assigned insurer (Harborline Mutual)
  in two separate Chrome browser contexts — one `--user-data-dir` shared a cookie jar and silently
  made both sessions the same principal, which invalidated the first pass. With isolated contexts:
  peer list and detail both return the substituted scope sentence with `leak_fields_found: []`,
  the lender note is absent from every peer payload, `/v1/tenants` 404, `/v1/members` 404,
  `/v1/loans` 403, `/v1/loans/{foreign}` 404, `/v1/approvals` 403, `assigned_count: 1`. Revocation
  is proven on a disposable peer the probe invites and accepts, so re-runs leave the screenshot pair
  intact: revoke 200, peer detail/list **401**, `access_revoked: true`, lender read 200. Eight
  screenshots at 1440×900 and 390×844 in `var/qa-cycle/privacy/`, transcript in `probe.json`. The
  demo workspace opens a persona switcher over the app, so the probe closes it before each capture;
  the first pass photographed that overlay and was discarded.
* **Final gates at `124123a`.** Python full suite **516 passed, 1 skipped, 0 failed**
  (`var/qa-cycle/junit-full-final3.xml`); targeted privacy/revocation **35 passed**
  (`junit-final-privacy2.xml`); migration/upgrade set **30 passed** (`junit-migrations-final.xml`);
  JavaScript **61 passed**; `tools/export_openapi.py --check` → "exports match the application";
  `git diff --check` clean; secret scan over all 18 changed files: 0 hits. A reverted experiment that
  widened the receipt gate to every peer is recorded above; the suite caught it at
  `test_scenario_b_insurance_exception`, which is the intended behaviour.
  `tools/migration_check.py` needs a pre-0015 database and exits 1 on an already-current copy, so it
  is not usable as a gate in this worktree; the persistent-state/upgrade suite is the gate.
* **Not done.** Agy cannot browse or screenshot, so no blind visual handoff was performed and no
  browser lane was delegated. The checkpoint `b7a6e14` is local to `qa/continuous-loop`, which has no
  upstream; nothing was pushed, deployed, merged or approved in this round.

## V5 completion and UX simplification · 2026-12-12

* **Engineering defects closed** — `standard_disclosure.py` requires `$` on captured monetary values so blank-form row numbers (`03`, `09`) never parse as money; `tasks.py` redacts legacy internal `origin_run_id` notes on peer reads while keeping lender provenance and `requested_fee_key`; `tasks.js` prevents resubmission on terminal `REJECTED` requests, requires positive coverage for `BOUND` binders, locks `requested_fee_key`, and guides reissue; `disclosure-studio.js` aligns fees by `fee_key` (or unique `section:label` on standard PDFs) and distinguishes one-sided fees from `$0.00`; `investigation.js` keeps claim provenance in structured `origin` (never copied into `instructions`), supports replacement requests, and exports the self-contained CSP-restricted closing review HTML package.
* **UX simplification (`app.html`)** — organized navigation around **Review** (`Findings`, `Documents`, `Investigation`), **Resolve** (`Correction`, `Evidence requests`), and **Prove** (`Review package`) with matching blocker/event counts (`Findings 5`, `Review package 6`); replaced the generic case-header summary with the exact blocker list and non-additive amounts (`$615.00 credit still due, $495.00 finance charge understated (separate), insurance binder missing`); removed duplicate `Request evidence` buttons when it is already primary in the case header and removed out-of-context `New loan` from the case action stack; tightened mobile spacing so the first finding starts above the fold at `390×844`.
* **Creative baseline** — `frontend/dossier/BUILD-NOTES.md` confirms the **loan dossier** hero replaced the rejected micrometer concept. No new mechanical or Blender studies were added.
* **Benchmark & pilot** — five unseen holdout PDFs (`tests/integration/test_closing_holdouts.py`) passed 5/5 exact match (including 1¢ overage and `$100.00` / `$100.01` boundary) with `release_allowed=false`. Grounded results and the unrun 5-case human pilot protocol live in [`docs/BENCHMARK-AND-PILOT.md`](BENCHMARK-AND-PILOT.md).
* **Verification gates** — Python `tests/unit tests/integration`: **488 passed, 1 skipped** (WinError 1314 symlink privilege skip); JavaScript: **54 passed**; `tools/export_openapi.py --check`: **matched**; SQLite copy: **22 migrations, `integrity: ok`**; `git diff --check`: clean; Chromium desktop (`1440×900`) and mobile (`390×844`): **0 console errors, 0 horizontal overflow** across all six case tabs.

## V5 verification handoff · 2026-12-12

* Canonical checkout `~/.local/share/opencode/worktree/98fd90/gentle-engine` on main.
  OpenCode committed `de704f7` and `7cd93b15593c2526578d387cbba5ee8bc500059a` locally.
  Product tree `2efdfaf8806bf2ae16c0eb873a006b62f9205b9d`. Fetched remote main `201c715`.
  Both commits passed diff checks and Gitleaks. keys.env remains ignored and untracked.
  No V5 push, cloud CI, deployment or FRMS approval.
* OpenCode DeepSeek Flash free reached its usage limit before collaboration edits.
  VT ARC required the campus VPN. No active implementation agents. Do not change models,
  consume promotional credits or enable paid fallback. Resume with the existing OpenCode owner.
* Local browser and art evidence under
  `~/.codex/visualizations/2026/12/12/01a2686d-abaa-7e01-a36b-60edb9e67869/integrated/evidence/index.html`.
  Authentic Chrome sessions with deterministic investigation wording, real service calculations
  and claim review. No new live investigation. The local review PDFs are separate QA deliverables.
  Four Cycles studies and a silent 49-frame gate.mp4 reuse Closing Engine. Interlock and
  Threshold await FRMS. Playback and all 18 Chrome captures verified in the offline review.
  Archive integrated/Verdict-V5-review.zip contains SHA256SUMS.txt and verification.json.
* Loopback 8178, var/astra-integrated, SYN-DEMO-0001. Hash-matched source PDFs, 62 LE
  and 70 CD fields. Revision 2 held with five blockers. Incomplete binder was rejected at v2.
  Replacement invitation retained the claim via the authenticated API, with separate instructions.
  Scoped account denied access to lender case. Completed binder through Chrome, v3, four blockers.
  Scenario and proposal preserved the snapshot. Separate approver produced v4, REVIEW_READY,
  credit $615, shortfall and understatement zero, APR 7.1288%. Independent readiness confirmation
  preserved v4. READY_FOR_EXTERNAL_REVIEW with release disabled, 25 audit events verified.
* Local Python regression passed 481 tests with one WinError 1314 symlink privilege skip.
  All 51 JS tests passed, both OpenAPI exports matched. SQLite 22 migrations, integrity OK.
  Repository benchmark 36/36 critical fields. Across 15 parsed inputs, 137 normalized financial
  scalars had their printed token on the reported page. This checks location, not semantics.
  Chrome checked documents and history at 390 and 1024 px and the offline packet from 320 to 1440 px.

### Next implementation, before broader release

1. Prevent standard_disclosure from consuming the next numbered row on blank forms.
   In cd_blank_model.pdf page 6, "02 Loan Amount" followed by "03 Existing Loan(s)" yields $3,
   and "08 Seller Credit" followed by "09" yields $9. Add negative tests alongside positive sample checks.
2. In investigation.js keep claim provenance in the internal origin object. External instructions
   currently copy the observation, run and report IDs. Redact previously generated instructions
   from peer reads without deleting the lender record. In tasks.js require coverage for BOUND,
   preview entered amounts and show reissue guidance for terminal REJECTED (retry returns 409).
3. Add unique-key fee alignment in disclosureRows. Studio compares only three matching scalars
   on the new pair. Missing changes include new processing $495, policy +$200 and settlement +$180.
   Preserve evidence-only authority. Then integrate borrower and professional exports and rerun gates.

## RECOVERY · synthetic disclosure PDFs · 2026-12-12

Recovered the interrupted follow-up on canonical `main`. The prior published checkpoint is `201c715`;
`de704f7` and this batch are local commits, not pushed.

* `SYN-DEMO-0001` now seeds its committed Loan Estimate and Closing Disclosure PDFs through the ordinary
  upload endpoint and worker. The other demonstration cases keep the JSON sample path. The typed estimate
  still creates version 1, the Closing Disclosure PDF applies version 2, and the Loan Estimate PDF stays
  evidence only.
* The synthetic format accepts `VERDICT SYNTHETIC LOAN ESTIMATE 1` and prefixes every pointer with its
  document kind. The closing-disclosure header, pointer shape and regenerated bytes are unchanged.
* Intake normalizes structured Loan Estimates, refuses schema-invalid fields, never turns an estimate into
  a version, and does not fall back to the standard parser once a recognized synthetic header is refused.
* Fixtures: `fixtures/synthetic/demonstration/loan_estimate.pdf` and `closing_disclosure.pdf`, both
  referencing `SYN-DEMO-0001`. They carry real estimate-to-disclosure fee changes: a new $495 processing
  fee, $200 more title-lender policy and $180 more settlement, producing the existing $615 cure and $495
  finance-charge understatement. Docker already copies `fixtures/` and only the operational `tools/`
  scripts; the PDF generator is not in the image.
* Focused tests: three parser tests and three intake tests, plus the existing PDF intake, parser security,
  persistent closing, field confirmation, transaction endpoint and one-command demonstration suites. All
  passed locally on Windows SQLite. Next: compare the estimate and disclosure fee lines in the report and
  confirm the demonstration copy.

## V4 · closing operations and financial review · 2026-12-11

Canonical checkout is `~/.local/share/opencode/worktree/98fd90/gentle-engine` on `main`.
The original project directory is an older feature branch. Other worktrees, including an
uncommitted Verify edit, were left alone. GitHub advanced from `7e1b995` to
[`e14f363`](https://github.com/aaravjj2/Verdict/commit/e14f363795a0882be2b802f0c514a72db15c6ec2)
by fast-forward. Tested product tree `d3f0b72cb1461327522c69cab5005c58e41ae5b3`.
[Linux regression run](https://github.com/aaravjj2/Verdict/actions/runs/48931830726) passed SQLite, PostgreSQL, JavaScript, Docker and the isolated showcase.

| Checkpoint | Result |
| --- | --- |
| `deb59f7`, `5280b0f` | Recovered OpenCode portfolio and scenario commits intact. The preview file had three tests. |
| `40f474e` | Bound the arbiter to the current evaluation, version, date and pack. Strict rates and cents, exact APR movements, disclosed terms, recalculated amounts and blockers. Ten focused tests. Removing $3,500 from $563,181.28 produces $559,681.28, below the $562,686.28 disclosure. Understatement is zero. |
| `2411bc2` | Explicit preview and correction review. Only an exact server-authorized operation set against the same case, version and evaluation enters the existing human confirmation dialog. |
| `792faf3` | Fixed the broken portfolio pager and switched to scoped portfolio records. Added hash-checked review counts, current and historical work filters, prioritized claim context, source navigation, printable Verify summary and retry for processing without duplicate uploads. |
| `e14f363` | Pinned alternatives remain local to the panel. The $614.99 alternative leaves $0.01 versus zero with $615.00. Mobile values stack. Approvers deep-link to the selected case. |
| This follow-up | Verify separates schema-only fields and uncertain extractions. The approver receipt reads actual case readiness after confirmation. No backend or migration changes since the full run. |

### Verification and demonstration

* Windows SQLite suite completed with 463 passes and one symlink-privilege skip (WinError 1314).
  Python sources were fixed throughout the run. Browser refinements continued during it.
  Both OpenAPI exports matched, SQLite integrity was OK with all 22 migrations, and 50 JS
  tests passed at publication. The frontend follow-up passes 51 JS tests and both schema checks.
* Local evidence directory under `~/.codex/visualizations/2026/12/12/01a2686d-abaa-7e01-a36b-60edb9e67869`.
  Open `walkthrough.html` for 22 linked Chrome captures and `summary.pdf` for the one-page print result.
  Fixtures supplied deterministic provider responses. MCP, authentication, reports, annotations,
  submissions, approvals and receipts used the real services. No paid or new external inference.
* Isolated `var/astra-journey` on loopback 8177, SYN-DEMO-0001. Revision 2 had five blockers.
  A reviewed claim led to an insurance request. A separate counterparty submitted a binder through
  the API. Revision 3 resolved insurance and retained four financial blockers. The reviewed scenario
  cleared the $615 shortfall and $495 understatement. They are separate measures. The snapshot
  stayed unchanged through submission. Independent approval produced revision 4, REVIEW_READY.
  The chain verified at 17 events. A separate readiness decision produced READY_FOR_EXTERNAL_REVIEW
  with the same terms and version, 19 verified events and release disabled. SYN-DEMO-0003 independently
  verified the receipt fix. In `var/astra-v4` on 8176 the no-binder control remained HELD.
* Verify used the repository CFPB fixed-rate sample PDFs and revised LE variant on separate synthetic
  cases. Four matched values changed, including $1,906.74 less cash to close and $1,658.10 more
  closing costs. Saved an APR discrepancy, compared the revision and recovered the original pair.
  Three-document preflight found one issue-date conflict and four ambiguous extractions.
* The prior `verdict-v3-frms` review remains pending. The local `review.html` packet includes two
  Cycles compositions and `instrument.mp4` (42 frames, 3.5 seconds) from the existing Closing Engine
  master. The shipped Dossier and motion preferences remain in place. No public deployment.
* The follow-up is the commit titled "Distinguish disclosure extraction gaps and read back confirmed readiness".
  Its exact SHA is available with `git log -1 --format=%H -- docs/PRODUCTION-STATE.md` at this checkpoint.
  Next, obtain the owner's local FRMS decision before integrating any proposed creative material.
  Cash to close and closing costs are paired disclosure values only. The arbiter does not project them.

## V3.2 follow-up: structured evidence-request provenance · 2026-12-11

V3.1 carried the originating observation, run, report hash and cited fields as free text in the
task's `instructions`. A request now also stores the exact claim, validated before the task exists.

* **Contract** — `TaskRequest` and `CounterpartyInvite` accept an optional `origin`
  (`run_id`, `report_hash`, `claim_group`, `claim_index`, `field_ids`). The server resolves the
  stored report, requires the same case and hash (`ORIGIN_REPORT_CHANGED`), a real claim index and
  a cited-field subset of that claim (`ORIGIN_INVALID`). Only a stored report can be an origin.
* **Schema** — migration 0022 adds the origin columns to `task`; `format_task` exposes `origin`
  only to lender-side reads, never to the counterparty.
* **UI** — Requests shows “Originating claim · type · group n · report hash” with an “Open the
  claim” action. It opens the exact report run and expands that claim in the V3.2 inspector, so
  request → claim → citation → request is a closed loop. `instructions` remains the readable note.

Verified: the integration test rejects a changed hash, a claim index outside the report and a field
outside the claim, then stores a valid origin and asserts the task projection. In the browser, the
saved report's TRID_ZERO observation created `task-390db5316cf5b229` with a `FINANCIAL` origin at
report `4a0adf83…`; Requests rendered “Originating claim” and the action reopened that run with
observation 2 expanded. JavaScript **48 passed**; the focused agent, onboarding, closing and
task-access suites passed.

## V3.2 interactive claim and evidence review · 2026-12-11

A saved report is now inspectable claim by claim in the same workspace. The inspector opens inline
under the claim, so the report keeps its context and the reviewer never leaves the case.

* **Claim inspector** — claim type, exact text, report revision and hash prefix, the current support
  classification, remaining uncertainty, and every reference resolved on demand: field value with
  extraction and review state, deterministic finding with amount/blocking, invocation receipt with
  tool/status/version, audit read with checked count and head, and the linked evidence request.
* **Evidence-to-claim navigation** — a citation button opens the existing evidence inspector over the
  report; the open claim is remembered per report run. Findings open in investigation, requests in
  Requests, the audit read in Activity, and execution receipts in the run record.
* **Support evaluation** — `DIRECTLY_SUPPORTED`, `PARTIALLY_SUPPORTED`, `UNSUPPORTED`,
  `CONTRADICTED` or `UNABLE_TO_VERIFY`; the default is `UNREVIEWED`. A resolving citation is never
  presented as positive support, and the inspector states that entailment is the reviewer's call.
* **Reviewer workflow** — a closer or approver saves an advisory annotation through
  `POST /v1/agent-runs/{run_id}/claim-reviews`. Annotations are append-only rows in `claim_review`
  (migration 0021) carrying the report hash, claim coordinates, type, classification, note,
  reviewer and time; each save appends `evidence.claim_reviewed`. The report JSON, its hash, the
  findings and `release_allowed` are untouched. An expected-hash mismatch is a 409.
* **Historical integrity** — old reports without `claim_type` are labelled with the same
  finding-or-source default the client uses, and annotations never rewrite them.

Verified: integration coverage for a stale hash, a missing claim, an overlong note, two reviewers on
different claims, summary counts, audit events, tenant isolation, run-token rejection and an
unchanged report hash. JavaScript **48 passed**. In the browser, `run-4c3a0bd28ef554ca` observation 1
was annotated `Partially supported` with the note that payer and provider choice were asserted
without their own cited fields; the badge and summary updated, the report hash stayed
`4a0adf83…`, and the form remained available for later reviewers. Captures:
`evidence/claim-review/desktop-claim-inspector.jpeg` and
`evidence/claim-review/mobile-390-claim-inspector.png` (390 px, no horizontal overflow).

## V3.1 evidence provenance and citation integrity · 2026-12-11

The independent review found that two citations in a historical Free-Pi report resolved to real
source fields but did not support the task and audit claims beside them. The fix is architectural:
every report claim now declares a type, and the server accepts only the receipt that can support it.

| Claim type | Accepted support | Rejected |
| --- | --- | --- |
| `SOURCE` | one or more inspected `field_ids` (optionally a finding) | no field, execution/task refs |
| `FINANCIAL` | a deterministic `finding_id` or an inspected `field_id` | neither finding nor field |
| `EXECUTION` | `invocation_ids` from this run's succeeded receipts | a field, finding, task or unknown receipt |
| `AUDIT` | the run's *valid* audit verification read | an invalid read, any field or other reference |
| `TASK` | `task_ids` present on this case | an unknown request or any field |
| `HYPOTHESIS` | nothing; it is labelled unverified | any reference |

`validated: true` means **structural** receipt resolution: every reference exists and belongs to
this run, revision and case. It does not mean the text is semantically entailed by the citation.
The independent check below found both fully and partially supported claims in the same report,
which is why V3.2 adds an explicit support classification instead of treating a resolving citation
as positive support.

* Schema: `EvidenceObservation.claim_type`, `field_ids`, `finding_id`, `invocation_ids`, `task_ids`.
* Server: `src/mortgage/services/evidence_review.py` validates each claim against the run's own
  receipts and stores `claim_support` counts with the report.
* Client: the prompt asks for typed claims; `normalizeDraft` keeps only the resolved type's
  allow-listed references (a mixed claim cannot be relabelled and then fail the server), never
  promotes an unsupported `SOURCE` note into `FINANCIAL`, and moves unsupported notes to
  limitations; the report renders the claim type and its receipt; `execution_receipts` is part of
  the compact context.
* Evidence requests carry the observation, run id, report hash and cited fields in the task's
  `instructions` (contract `CounterpartyInvite.instructions`), shown in Requests as "Request context".
  The context is consumed once, so a cancelled sheet cannot attach it to a later request.
* Historical reports without `claim_type` still render: a finding-only observation is labelled
  `FINANCIAL`, otherwise `SOURCE`, and there is no support summary.

Verified: adversarial test covers a field cited for an execution claim, an execution claim with a
foreign receipt, an audit claim citing a field, a task claim citing another case's task, a source
claim with no field, and a mixed claim (execution + finding). A fresh external Free-Pi run
`run-4c3a0bd28ef554ca` completed at 39,152 tokens with 12 model-selected MCP calls and claims:
3 SOURCE, 6 FINANCIAL, 1 EXECUTION with six receipts, 1 AUDIT, 1 TASK and 1 HYPOTHESIS; report
hash `4a0adf8311154e6b`, audit valid, `release_allowed=false`, key absent from log/DB/report.
The human-confirmed request `task-b25d6f47d5578032` preserves finding `fnd-683412eb73642ba0`,
run `run-0f8a73ce1d80c016`, report `e983397d1c74f818` and four cited fields.

### Semantic claim inspection (independent, against persisted data)

The report above was checked claim by claim against the database, not only against the schema:

* **EXECUTION** — all six invocation ids resolve to `SUCCEEDED` read receipts on this run at
  version 2, with the tool names in the claim text.
* **AUDIT** — the stored read is `valid=true`, `checked=20`, no bad sequence; the claim matches.
* **TASK** — `task-b25d6f47d5578032` is `INVITED`, permits exactly `amount_minor`, `fee_key`,
  `reason`, has zero submissions, expires 2026-12-14, and is linked to the zero-tolerance finding.
* **SOURCE** — every cited field exists, is `VALIDATED`/`extracted`, and its raw text and
  normalized value match the quoted numbers (e.g. 49500, 56268628, 7.1163, 108000).
* **FINANCIAL** — finding ids, rule ids, statuses, blocking flags and amounts match the stored
  evaluation (49500, 12000, 61500, 49500, `UNKNOWN` hazard, `PASS` APR).

Two claims are **partially** supported and are recorded as limitations rather than false:
observation 0 also asserts the payer and provider choice without citing those fields, and
observations 1, 3 and 5 include loan-summary facts inside `FINANCIAL` claims. The model was honest
that the LE/CD settlement-fee comparison was not verified at field level. No claim asserted
approval, release, funding, a wrong revision or another case's data.

### V3.1 release verification (final tree)

* Python: full `tests/unit` + `tests/integration` suite exit 0, one Windows symlink skip.
* JavaScript: **48 passed** on the V3.2 tree (47 at V3.1).
* OpenAPI: `tools/export_openapi.py --check` reports the exports match the application.
* Browser: the saved report renders claim badges, the support summary and resolved receipts; the
  evidence-request sheet still shows the carried observation/run/report context; release stays
  disabled.

## V3 transaction intelligence checkpoint · 2026-12-11

| Item | State |
| --- | --- |
| Publication | GitHub `main`. OpenCode handed over local `6a4dc1e` with published `7018de7` as its ancestor. Verify the remote tip with `git ls-remote origin refs/heads/main`. |
| Tested checkout | `<codex folder>/worktrees/verdict-v3/Verdict`, local `codex/verdict-v3`. Product commits `67fccf2` and `c1efa2b`. |
| Runtime | Existing OpenCode Python 3.13 environment with candidate `src` on `PYTHONPATH`. Synthetic API, worker and frontend at `http://127.0.0.1:8155`, deterministic provider at `:8154`. |
| Preserved sessions | OpenCode `:8100` and its clean `main` checkout are in use. The earlier Codex worktree's uncommitted Verify patch remains there. Its recovery feature already reached this history via `bff57df`. |
| Ownership | Lead integrated the workspace and borrower UI. Independent domain and product reviewers checked financial sources, exact deltas and Requests. Creative review produced the FRMS packet and found the desktop source-link defect. |
| Release boundary | Synthetic workflow, `release_allowed=false`. Creative integration requires a local human FRMS receipt. |

Delivered immutable snapshot comparison in History with exact cents and percentage points, timeline links and original disclosure inspection. Reconciliation requires an explicit PASS to call a check resolved. Desktop findings open original evidence. Borrower Verify compares its selected documents even after a newer upload, distinguishes reviewed amounts and preserves the selected pair on reload. The case financial outcome separately exposes the first accepted estimate and latest accepted disclosure with field provenance and artifact authorization. Requests connect findings, submission receipts and reassessment status.

- Full Python suite: **450 passed, 1 skipped** for Windows symlink privileges. JavaScript: **45 passed**. OpenAPI export and targeted serial migration tests passed. The last reassessment patch changed JavaScript only and was included in the JavaScript run.
- Chrome verified History and the evidence inspector at desktop and mobile sizes. Three real synthetic PDFs verified exact source linking, revised comparison, saved discrepancy recovery and zero replayed writes. Independent counterparty QA recorded the same binder receipt for two identities. Reassessment of v3 still showed the $615 shortfall and release disabled.
- Browser Evidence Review used a deterministic local provider against the real API and run-scoped MCP server. Run `run-2d6f258c640185a7` completed with seven calls, a valid audit, a cited original field and the same report hash after reload. No new external inference was exercised.
- Local evidence in the chat visualization root: `verdict-v3-before`, `verdict-v3-after`, `verdict-v3-borrower`, `verdict-v3-requests-qa` and `verdict-v3-python.xml`.
- Creative packet: `verdict-v3-frms`, including desktop and portrait concepts, film contact sheets and provenance. The shipped Dossier film remains in use while approval is pending.
- The transaction milestone reached GitHub as `783ddca`. [GitHub CI](https://github.com/aaravjj2/Verdict/actions/runs/48873033726) passed SQLite, PostgreSQL, JavaScript, Docker and the isolated showcase rehearsal.

### Document studio follow-up

The Documents register now opens a side-by-side comparison for two accepted PDFs from the same case. It aligns supported financial fields by verified schema paths, exposes exact amount and rate changes, and links each value to its review and extraction record. Inspection uses the same-origin browser PDF viewer under the existing content policy. Both originals remain available in separate tabs. Unrecorded source pages remain unrecorded.

Actual Chrome and independent browser QA verified the benchmark LE and CD, an earlier and revised CD, a $1,906.74 cash-to-close decrease, field search, keyboard source navigation, inspector heading focus and mobile fit at 390 px. Both native PDF panes rendered. JavaScript **46 passed**. This follow-up changed frontend and JavaScript tests only. Screenshots are in `verdict-v3-studio` and `verdict-v3-studio-independent`.

The studio milestone reached GitHub as `dc6f683`. [GitHub CI](https://github.com/aaravjj2/Verdict/actions/runs/48874285787) passed all five jobs.

### Investigation reassessment follow-up

Saved reports compare in chronological order from either entry point. Findings that passed, remained open, first appeared, or lacked a comparable later check are distinct. Conflicts preserve same-ID changes, and evidence comparisons identify changed captured metadata without assuming field values were archived.

In Chrome, `SYN-DEMO-0002` progressed from a recorded evidence request and accepted binder to a v3 report, separately approved correction and v4 reassessment. The earlier and later report hashes stayed intact, the shortfall changed from $615.00 to $0.00, the 20-event audit verified after approval, and release stayed disabled. Reports used the deterministic local provider against the real MCP server. JavaScript **47 passed**. Artifacts are in `verdict-v3-closed-loop` and the local `verdict-v3-demo.md` guide.

Next batch: carry the selected investigation observation and its real citation through a human-confirmed request, receipt and reassessment. Evaluate the linked reports with an authorized external provider. Start from verified main history and keep a recoverable checkpoint.

## Authoritative branch and publication

| Item | Value |
| --- | --- |
| Repository | https://github.com/aaravjj2/Verdict |
| Branch | `main` only (all redundant remote branches retired) |
| Unified consolidation commit | `f0fed43` |
| Branch cleanup | `agentplace/final-integration`, `feat/standard-document-intelligence`, `lablab/evidence-review-agent`, `submission/agent-stack-48` deleted after ancestor checks |
| PR #4 | Already merged; its commits are ancestors of `main` |

Recent checkpoints (git is authoritative; run `git log -1 main` for the head):

| Current head | Date | Notes |
| --- | --- |
| `dd14d13` | 2026-12-11 | V3.2 inline claim inspector, resolved references and advisory support reviews |
| `1152abd` | 2026-12-11 | V3.1 typed claims validated against their own receipts; request provenance |
| `c4c0560` | 2026-12-11 | Session-authenticated relay for providers without browser CORS |
| `51b810e` | 2026-12-11 | Deterministic cross-document contradiction intelligence |
| `54e1c9d` | 2026-12-11 | UX-audit hardening: scoped provider keys, sign-out clearing, API-origin rejection, Verify recovery |
| `3cc913d` | 2026-12-11 | Demo guide accessible-name fix |
| `0e52ed3` | 2026-12-11 | Provider model suggestion + production-state record |
| `b630791` | 2026-12-11 | Free-Pi HTTP 400 `model_not_supported` classification restored |

## Verification baseline (unified tree)

| Gate | Result |
| --- | --- |
| Python (`uv run pytest tests/unit tests/integration`) | exit 0, one Windows symlink skip (V3.1 final tree) |
| JavaScript (`node --test tests/js/*.test.mjs`) | 47 passed |
| Migration 0020 upgrade | applies to a pre-0020 database, correct columns, re-open no-op |
| OpenAPI exports | `tools/export_openapi.py --check` passes |
| Browser | landing + cinematic intro, sign-in, workspace, Verify 9 steps, Evidence Review structured report (persisted, hash, citations), mobile 390 px |
| Evidence Review end-to-end | six read-only MCP preflight reads + one model tool call, validated report saved with SHA-256, audit chain verified, `release_allowed=false` |
| Contradictions | 8 unit classification tests; integration test for endpoint + report embedding; live browser case with 1 confirmed + 3 ambiguous findings |
| Model relay | 4 integration tests: session/key required, forwarding without cookies, provider error pass-through, unlisted origin rejected |
| Free-Pi transport (real provider) | `GET /v1/models` 200 through the relay; chat with an invalid key returned the provider's 403; no key in logs, database or report |
| Real Free-Pi inference | run `run-639e278bd2bc1042` COMPLETED: 16 model-directed MCP calls, 403,666 provider tokens, 7 cited observations (23 citations), 1 confirmed + 3 ambiguous contradictions, report SHA-256 `f9fc960bd6788a42`, audit valid, `release_allowed=false`, key absent from log/DB/report |
| Financially grounded real run | run `run-0f8a73ce1d80c016` (SYN-DEMO-0001) COMPLETED: 68,872 tokens (53,682 prompt + 15,190 completion), 12 model-directed MCP calls, 9 observations / 24 citations, $615 cure and $495 finance-charge understatement quoted separately, report SHA-256 `e983397d1c74f818`, audit valid, `release_allowed=false` |
| Token efficiency | 403,666 -> 68,872 provider-reported tokens (-83%, under the 100k target; stretch <40k not met). Context is the compact case summary; evidence is fetched on demand and bounded to 90 financially relevant fields |

Environment: Python 3.13.17 with SQLAlchemy 2.1.9 pure-Python (Windows Application Control
blocks the compiled wheel). Do not recreate `.venv`; do not upgrade SQLAlchemy.

## Local recovery references (preserved, not published)

| Reference | Commit | Purpose |
| --- | --- | --- |
| `checkpoint/evidence-review-opencode` | `4b2c076` | OpenCode consolidation checkpoint |
| `checkpoint/evidence-review-codex` | `bf23504` | Codex workflow checkpoint |
| `checkpoint/evidence-review-unified-pre` | `4b94287` | Codex tip before unification |
| `work/evidence-review-product` | `4b94287` | Codex worktree branch (occupied worktree; do not move) |
| `work/unified` | `bff57df` | Unified branch with Verify recovery |
| `work/evidence-review-consolidation` | `4b2c076` | First consolidation branch |
| `submission/agentlab`, `feat/standard-document-intelligence` | `e132dfb` | Historical tips |

## Running services (local, disposable)

* Demo API on `http://127.0.0.1:8100` from `var/journey` (synthetic demo, may be restarted).
* Local OpenAI-compatible mock provider on `http://127.0.0.1:8141`
  (`<local temp folder>\opencode\freepi_mock.py`). Synthetic only; no real key.
  The demo server must be started with `MODEL_ROUTER_ORIGINS` including both
  `https://inference.freepi.ai` and `http://127.0.0.1:8141` for the mock to pass CSP.

## Contradiction intelligence

* `GET /v1/loans/{loan_id}/contradictions` returns a deterministic, read-only analysis of
  extracted disclosure fields: same-kind revision disagreements and cross-document equality
  for loan amount, note rate and term.
* Each item carries a classification (`CONFIRMED_CONFLICT`, `POTENTIAL_DISCREPANCY`,
  `LEGITIMATE_REVISION`, `AMBIGUOUS_EXTRACTION`, `MISSING_EVIDENCE`), severity, exact cents
  impact where monetary, and the source artifact, applied version, page, JSON pointer and
  field id for every value. Values the extractor never emitted are not invented.
* The Evidence Review preflight and the model prompt include the analysis; saved reports
  embed it under `contradictions` and hash it with the report. The model explains a
  conflict but cannot change the deterministic values or resolve it.

## Provider transport

* Direct mode: the browser calls the allowlisted provider origin itself. CSP `connect-src`
  and `MODEL_ROUTER_ORIGINS` permit exactly those origins.
* Relay mode: some providers (Free-Pi) send no CORS headers, so the browser calls
  `POST /v1/model-relay/chat/completions?base=…` (and `GET /v1/model-relay/models`) on the
  Verdict origin. The relay requires a signed-in session, forwards the key only to an
  allowlisted origin, never stores, logs, echoes or audits it, sends no cookies upstream and
  does not follow redirects. The browser supplies the key in `X-Provider-Key`, so the
  session credential still uses the ordinary header/cookie path.

## Invariants

* Deterministic arbiter values are authoritative; the model narrates, never computes.
* A model proposal is separate from, and cannot perform, human approval.
* `release_allowed` stays `false`; a review never authorizes closing or disbursement.
* Provider keys live only in the browser (this site's storage) and go only to the chosen router.
  They are not written to runs, reports, audit rows, logs or receipts.
* Evidence text is untrusted data, never instructions; citations resolve server-side.

## Continuous improvement log

| Cycle | Objective | Result |
| --- | --- | --- |
| 1 | Restore Free-Pi HTTP 400 `model_not_supported` guidance | Implemented, JS + Python tests, live browser check |
| 2 | One-click Free-Pi model selection | Router selection prefills `deepseek-v4.1-flash`; JS test + live browser check |
| 3 | Workspace accessibility | Demo guide name matches visible text; Lighthouse zero findings |
| 4 | Provider-key scope and Verify recovery from the UX audit | Scoped storage, sign-out clearing, API-origin rejection, route guard, retry wiring, mobile input fix; tests + live browser checks |
| 5 | Deterministic cross-document contradiction intelligence | Read-only endpoint, report embedding, model context; unit + integration tests; browser-verified on a synthetic conflict case |
| 6 | Real-provider transport | Session-auth relay for CORS-less providers; real Free-Pi models call and 403 auth path verified without exposing the key; actual inference awaits the user's key |
| 7 | Real Free-Pi inference and JSON hardening | Key auth confirmed; fixed relay CSRF header and Verdict-envelope error labelling; compacted evidence prompt; added one bounded JSON repair turn and uncited-observation normalization; real review completed with 16 MCP calls and 23 citations |
| 8 | Efficient financially grounded investigation and closed loop | Targeted retrieval, bounded evidence and safe dedupe cut tokens 83%; real SYN-DEMO-0001 run completed with separate $615/$495 figures; observation -> prefilled evidence request; stale-report rerun button |
| 9 | Reassessment and borrower comprehension | Report comparison shows resolved / still open / new findings and conflicts; stale reviews prompt a current-revision run; Verify separates financial changes from metadata, states the net monetary direction, and the resume flow was re-verified end-to-end with CSP enforced |
| 10 | Resolution and approval audit fixes | Evidence requests now link the finding; APR/finance-charge previews and correction gating no longer hide valid work; the approver sees submission values and the review's revision status; reassessment copy is accurate; the reconciliations tab shows resolved/still-open/new findings; open requests use real task states; report typography, citation and list grammar refined; mobile case figures become a two-column ruled grid |
| 11 | Interactive evidence inspector | Report citations and the documents register open an integrated inspector with the source page (or an honest open-document fallback), the extracted value, pointer, page, review/extraction status, sensitivity, linked contradictions and finding navigation; PDF artifacts are served inline with `nosniff` |
| 12 | Transaction timeline | The history tab now presents an authoritative, filterable timeline of documents, deterministic financial results, investigations, evidence requests, corrections and decisions, each with a hash-chained receipt, document inspection and financial-detail navigation; inspector panes fit the viewport |
| 13 | V3.1 claim-to-receipt provenance | Typed claims (SOURCE/FINANCIAL/EXECUTION/AUDIT/TASK/HYPOTHESIS) validated against their own receipts; authority assertions rejected; evidence requests carry finding, run, report hash and cited fields; adversarial tests and a fresh Free-Pi run covering every claim type |
| 14 | V3.2 claim and evidence review | Inline claim inspector with resolved field values, findings, execution receipts, audit reads and tasks; citation-to-source, finding, request, activity and run navigation; five explicit support classifications with append-only advisory annotations bound to the report hash; desktop and 390 px captures |
| 15 | Structured request provenance | Evidence requests store a validated origin claim (run, report hash, claim coordinates, cited fields); Requests links back to the exact claim in the report run, and the counterparty never sees internal origin data |
| 16 | Production consolidation and release-gate repair (2026-12-15) | One canonical `main`: four superseded worktrees retired and both local branches deleted after proving every file and commit was already contained. Two defects that only the full browser release gate surfaced were fixed — the counterparty receipt hid its own submission id whenever full detail was rendered, and the driver read the decision's audit receipt without opening the disclosure `82cffd6` moved it into. Full gate green: release acceptance passed, Python 519/1 skipped/0 failed, JS 63/0 failed, OpenAPI exports match |

## Consolidation and production verification — 2026-12-15

Scope: the real checkout at `<projects>\Verdict`. No clone, branch, worktree or
force operation was created. Canonical `main` is the only branch.

### Git — VERIFIED

| Item | Final state |
| --- | --- |
| `main` | `5af0941`, ahead of `origin/main` (`b570296`) by 9 |
| Local branches | `main` only (`integration/v5.1-privacy` and `qa/continuous-loop` already merged, then deleted) |
| Worktrees | one — the canonical checkout |
| Stash | empty |
| Working tree | clean |

Every retired worktree was proved reachable from `main` first: `verdict-v3` (`587a3dc`), `happy-island`
(`8656b39`), `evidence-review-product` (`4b94287`), `gentle-engine` (`31736a7`). All five candidate
commits — the two dangling amend attempts, the two WIP stashes, and the retired heads — are trees whose
file list is a subset of `main`. The only uncommitted work found anywhere was `verify.js` in
`evidence-review-product`, whose 16 functions are all present in `main`'s newer 113 KB version; that diff
is saved at `artifacts/Verdict-QA-Cycle/retired-worktree-evidence-review-verify.patch`, and the retired
heads are listed in `retired-worktrees.txt` beside it. Two untracked demo runtime files from
`happy-island` (`showcase.secret`, `tunnel.url`) were preserved to `Verdict-QA-Cycle`. The merge at
`caa58e3` used the `ours` strategy; it was verified that no QA content was lost, because the cherry-pick
`046cf4f` carries that tree and `f52af48` already contained `qa/continuous-loop`'s base `76ea74b`.

### Baselines — VERIFIED

Python `520` collected: `519` passed, `1` skipped, `0` failed. JavaScript `63` passed, `0` failed across
11 files (Node 26 reports its summary with `ℹ`, not `#`). OpenAPI export check: exports match.

### Defects found and fixed — VERIFIED

1. **The counterparty receipt did not show its own submission id.**
   `frontend/shared/ws/presentation.js` printed the id with `detail ? "" : ...`, so the visible line
   appeared only when full detail was *not* requested, while `detail` defaults to `true`. The id existed
   only inside a collapsed `<details>` JSON blob. Root cause: an inverted conditional. Fix: render the id
   as an always-visible line. Regression test `tests/js/receipt_identity.test.mjs` fails on the previous
   behaviour and passes after it.
2. **The release driver read a collapsed disclosure.** `tools/verify_release.py` asserted
   `[data-recorded-receipt]` without opening the "Decision identifiers" disclosure that `82cffd6` moved it
   into. The driver now expands the disclosure that holds the receipt. This was a stale driver, not a
   product regression — the disclosure is a deliberate presentation choice.

Both defects were found by the real browser release gate, not by the unit suite. Release acceptance now
passes end to end with 18 screenshots; its 9 console errors are the deliberate refusals under test
(403 segregation of duties, 401 after revocation, 404 peer scoping) plus one teardown disconnect.

### UI — VERIFIED

| Surface | Entry | Verified |
| --- | --- | --- |
| Landing introduction film (9.0 s) | `/` | Headline renders after the film settles and after "Skip film"; no overflow at 1440×900 or 390×844 |
| Sign-in | `/signin.html` | Renders; no console errors |
| Production dossier | `/dossier/` | `THE CLOSING ENGINE` beat reached and captured |
| Workspace | `/app.html` | `tools/verify_session_browser.py` passed at both sizes |

Canonical copy, unchanged and confirmed in the rendered page:

* Landing headline: **"The figures either agree, or they are held."**
* Landing subheading: "Built for mortgage closers, closing managers, and compliance QA teams. Unlike…"
* Dossier introduction: **"THE CLOSING ENGINE"** — "Four parties converge on one closing decision.
  Release waits for human authorization."

No `$615` headline exists anywhere in the product; that figure is a synthetic demonstration amount.
The static Devpost submission page was not used to replace any product surface. Evidence:
`evidence/ui-verification-2026-12-15/`.

## Publication and verification — 2026-12-15 (cycle 17)

### Published

`main` was pushed to `origin/main` as `b570296..e57528f`. Before the push, the eleven commits were swept:
no credential-shaped strings in the diff, no tracked `keys.env`/`showcase.secret`/`tunnel.url` (none in
history either — `keys.env` is gitignored), and no file over 1 MB introduced (the 470 multi-megabyte `.blend`
sources already on `origin/main` were not touched). One redundant capture, `home-skipped-1440x900.png`,
was byte-identical to `home-settled-1440x900.png` and was dropped before publishing.

### CI run 41 — all five jobs green

| Job | Result | What it proves locally unverifiable |
| --- | --- | --- |
| `javascript` | pass | — |
| `python-sqlite` | pass | — |
| `python-postgres` | pass | The PostgreSQL lane. No Postgres exists on this workstation. |
| `docker` — build + smoke | pass | The container image builds and serves. No Docker exists here. |
| `showcase` — Postgres + API + worker, two-visitor rehearsal | pass | `deploy/compose.showcase.yml` runs as a stack. |

The two lanes blocked locally were therefore verified by real infrastructure rather than skipped.

### Three latent risks — investigated, none is a defect

1. **Non-WORM audit head.** `audit.append` takes `SELECT … FOR UPDATE` on `audit_chain_head`, then
   conditionally updates it, then writes the envelope; `audit_event` carries `UNIQUE (chain_id, seq)` and a
   failing conditional update raises `AUDIT_CHAIN_CONFLICT`. A racing writer cannot silently fork the chain —
   it is refused. Absence of WORM storage is a deployment gap, and it is already stated in
   `docs/BACKEND-MAP.md` ("signed external checkpoints and WORM are absent"). Not a code defect.
2. **Audit-event idempotency.** The prior concern does not reproduce. The product's claim is
   *tamper-evidence* ("records a tamper-evident review package"), not exactly-once effects, and `UNIQUE
   (chain_id, seq)` plus the compare-and-set above make a duplicate `seq` impossible.
3. **Organization-level peer fee key.** Looked reachable, and is not. `invited_fee_key` is written by exactly
   one call site (`accounts.py:299`), which immediately sets `task_scope_id`; `create_request` refuses any
   assignee that already has a scope; and `/v1/loans/{id}/tasks` rejects a `fee_key` outright (422). So a fee
   scope and its key cannot diverge. Locked by
   `tests/integration/test_task_peer_instructions.py::test_a_fee_key_can_only_reach_a_task_scoped_peer`.

### Deployment readiness

`deploy/README.md` gained a host-choice table (Vultr / Google Cloud / any VM), a backup path for hosts without
S3, and — previously absent from the whole repository — a **rollback** procedure. Migrations are forward-only
(`db/migrations/0001…0022`, no down scripts), so a rollback means the previous commit *and* a matching dump;
the README now says so, and says to prefer a forward fix for an application-only regression.

### Entry surface — confirmed, and one stale claim corrected

`/` serves the film-first landing (`frontend/index.html`, `video#film`), *not* a redirect to `/dossier/`;
`docs/production/IMPLEMENTATION-STATUS.md` said otherwise and was corrected. `frontend/media/film/desktop.mp4`
and `frontend/dossier/assets/film/desktop.mp4` hash identically, so the workspace's **Replay intro** →
`/dossier/?next=…` replays the same film the visitor first saw. `/dossier/` and `/v3-performance/` both return
200 and neither is linked as an alternative entry. The canonical cinematic entry is `/`.

### Screen recording — captured, not inherited

The handoff recorded screen capture as unavailable. That was wrong: `ffmpeg` 9.0.2 ships on this machine, so a
genuine walkthrough of the current build was recorded with Playwright video against the running demo server.

`evidence/walkthrough-2026-12-15/verdict-walkthrough-2026-12-15.mp4` — 34.76 s, H.264, 1440×900, 5.52 MB,
30 detected scene changes. It shows the landing film settling, the dossier beat, sign-in as the closer, the
loans and portfolio registers, and the `SYN-DEMO-0001` examination with its blocking findings. Two stills
(`walk-loan.png`, `walk-dossier.png`) accompany it.

This is a recording of the code as committed at `3c52722`. The earlier `Verdict-Demo.mp4` (153.8 s) is not in this
repository — it exists only in the Devpost submission package — and it predates these fixes, so it is **not**
evidence for this build.



