# Change ledger — synthetic demo and first-user pass

Base: `main` @ `31755527f11e96e1e5860ef955f172e2b7f171a6` ("Consolidate Verdict into one release (#2)").
This patch was not merged, pushed or deployed. Each entry gives the defect or goal, the change, and the evidence
that was observed. `release_allowed` is false everywhere, as before.

Not changed: the production dossier film and its assets, the deterministic financial engine, the
authorization model, the approval rules, the audit chain, the published API in both application modes
(`tools/export_openapi.py --check` → "exports match the application").

---

## 1 · Synthetic demo with no setup

**Goal.** A first user had to run `provision_workspace.py`, copy an invitation code, invite staff, create
a case and upload a disclosure before seeing any examination. The film introduces the product, but
the workspace was empty without that preparation.

**Change.**

- `tools/serve.py --demo` runs the release in its own data directory (`var/demo`, never the operator's
  database). Once the server answers, it builds a synthetic office **through the product's own HTTP API**,
  using the same login, invitation, case, upload, evidence-task, proposal and evaluation routes a person
  would use. The seeded state therefore comes from the server, not from fixtures written into tables.
  `--demo --reset` discards that directory and seeds again. It refuses any non-empty directory that has no `demo.json`.
- `src/mortgage/demo_workspace.py` is the seeder and its manifest. It creates four people (administrator, closer,
  independent approver, insurer counterparty with a server-issued subject) and four cases:
  - `SYN-DEMO-0001` — disclosure applied and examined, HELD (TRID cure $615.00, finance charge understated
    $495.00, APR 7.1163% → 7.1288%).
  - `SYN-DEMO-0002` — binder request outstanding to the insurer.
  - `SYN-DEMO-0003` — correction proposed by the closer, waiting for the independent approver. A validated
    binder is on file (coverage $450,000), so hazard insurance is PASS.
  - `SYN-DEMO-0004` — empty intake.
- Settings: `SYNTHETIC_DEMO_MANIFEST` (`db.py`). `config.py` **refuses** it when `APP_ENV` is not local or when
  `DEMO_MODE` is on, so it cannot reach a deployed environment or mix with the static-token mode.
- `GET /v1/demo/workspace` (`api/app.py`) exists only when that manifest is set. It is `no-store` and grants
  nothing. Sign-in still goes through `POST /v1/session/login`. It lists personas and their fixed synthetic
  passphrases. Invitation codes are stripped.

**Evidence.**

- `tests/integration/test_synthetic_demo.py` (new, 4 tests, passing):
  - config refusal;
  - endpoint absent without the manifest, with invitation codes absent from the view;
  - `--reset` refusing a non-demo directory;
  - an end-to-end `serve.py --demo` subprocess that reaches four cases, with `release_allowed` false on each
    and hazard PASS on the approval case.
- In a browser on the dev harness, the sign-in page showed "preparing" and then the ready list of four people.

## 2 · Sign-in: one-click synthetic roles

**Change.** `signin.html` `#demo-personas`, `lib/demo-personas.js`, `auth.js`, `access.css`. The section appears only
when `/v1/demo/workspace` answers. Each person shows their role and the case waiting on them, and signs in with
one click through the normal login call. When there is no demo, the page is unchanged.

**Evidence.** Rendered at desktop width and at 390 px. Approver, closer and insurer each signed in with one click.

## 3 · Workspace guide

**Change.** `shared/ws/demo-guide.js` (mounted from `app.js` after the workspace is ready) and `product.css`.

- A "Synthetic demo · Guide" flag sits in the strip. It has the accessible name "Synthetic demo guide".
- The sheet lists the four cases, who acts next on each, and an action:
  - **Open** the case when it is yours;
  - **Continue as …** to sign in as that person through the normal login.
- On first entry the sheet opens scrolled to the top, with focus on the signed-in person's own case.

**Defects found and fixed during verification.**

- The sheet first opened scrolled to its end, with focus on the last button. It now opens at the top with focus on the persona's
  case (re-verified).
- At 375 px, the flag pushed "Sign out" off-screen. The flag is now compact under 640 px, the right
  cluster keeps its natural width and the organization name ellipsizes. Measured: Sign out spans 318–357 px
  in a 375 px viewport (re-verified in a fresh browser).

## 4 · Examination and approval accuracy

| Defect (observed) | Fix | Verified |
| --- | --- | --- |
| The approval sheet said "Hazard insurance evidence is missing" for a case whose server hazard check was PASS. The line was canned text. | `core.js` `hazardHeadline()` builds the line from the server's hazard status, inputs and problems. The canned DTI line is used only for NOT_APPLICABLE. | SYN-DEMO-0003 approval sheet: false line gone. SYN-DEMO-0001 hazard row accurate. |
| Badges showed raw enum text (`NOT_APPLICABLE`). | `badge()` replaces underscores with spaces. | "NOT APPLICABLE" in the examination. |
| The proposer showed only an opaque id, so an approver could not tell whether they had proposed the change themselves. | `approvals.js` shows "You" / "Another identity" plus the id. Frontend only; the server still enforces segregation (a proposer's own approval is refused). | "Proposed by: Another identity usr-…" |
| "N validated submissions" counted every submission. | Counts only `state === "VALIDATED"`. | "1 validated submission" |
| The approval sheet printed the raw APR values (no unit, unformatted precision), unlike every other screen. | Formatted with the shared `percent(x, 4)`. | "7.1163% / 7.1288%" |
| Investigation header labels overlapped at medium widths ("understatAPRdisclosed"). | Clearer labels ("Finance charge understated", "APR disclosed", computed value on its own line). In `ops.css` the label wraps with a minimum height so values align. | Re-rendered: labels wrap, values align. |
| Finding summaries grew unevenly and pushed cards apart. | `ws.css` / `ledger.css` clamp the summary at 2–3 lines and align it to the top. | Re-rendered on SYN-DEMO-0001. |

## 5 · Backend: origin guard behind a proxy

**Defect.** `api/accounts.py` derived the browser origin from the scheme and host the process received. Behind a
TLS-terminating or rewriting proxy (observed on the dev harness), writes from the product's
own pages were refused as cross-origin, and the session cookie's secure flag followed the internal `http`
scheme instead of the public `https` one.

**Change.** `browser_origin()` uses `settings.public_origin` when it is set. The write guard, the cookie
secure flag and logout all use it. When `public_origin` is unset, behaviour is unchanged, and the guard is no weaker:
it still compares against one configured origin.

**Evidence.** These pass: `test_agent_security`, `test_backend_repair`, `test_task_access_revocation` (33),
`test_worker_and_security` (34), `test_customer_onboarding`. Login, approval and counterparty submission
then succeeded through the proxy.

## 6 · Dossier links

**Defect.** `/dossier/index.html` linked to `/signin.html` with absolute paths, which break when the release
is served under a prefix. **Change.** Four links became `../signin.html`. The dossier itself is unchanged.

## 7 · Documentation

`README.md` ("Try it in one command") and `QUICKSTART.md` ("Shortcut · the synthetic demo") document
`--demo` and `--reset`.

---

## End-to-end browser run (dev harness, synthetic data)

1. **Approver** (one click), at desktop width.
   - The guide opened with focus on SYN-DEMO-0003.
   - The approval sheet showed accurate hazard, proposer, APR and evidence lines.
   - Approve → the confirmation showed the intent hash and v3 → the queue read "No proposal is waiting".
   - The server showed v4, REVIEW_READY, `cure_credit_minor` 61500, `release_allowed` false.
2. **Continue as Casey Closer** (from the guide): opened the SYN-DEMO-0001 examination with clean findings and
   header figures.
3. **Insurer**, at 390 px in a fresh browser.
   - The guide opened, then "Open SYN-DEMO-0002" led to the scoped five-field form.
   - Submitted coverage 450,000.00, premium 1,450.00 and effective date 2026-12-01.
   - The server returned "Evidence accepted", VALIDATED, and the receipt was read back.

## Tests

- Passing:
  - `tests/integration/test_synthetic_demo.py` (new, 4).
  - `test_intro_consolidation` (a legacy-film test that failed before now passes).
  - `test_customer_onboarding`, `test_agent_security`, `test_backend_repair`, `test_task_access_revocation`,
    `test_worker_and_security`, `test_round16_counterparty_receipts`.
  - `export_openapi.py --check`.
- `node --check` passes on every changed module. `node --test tests/js/*.test.mjs` gives 34/38. The 4 failures are
  `interop.test.mjs` hitting ENOENT, because `peers/` was not checked out in this environment.
- Failing here, on the original too: two tests in `test_operations.py` that copy the excluded directories.
  Not caused by this patch.
- Not completed in this environment: `test_m6_remediation`, `test_refinement_round4`,
  `test_refinement_reading` and `test_round13_disclosure_recovery`, which exceed the 50 s command limit.
  Run the full `uv run pytest` and `verify_release.py` before merging.

## Limits

- This was a sparse checkout, without `creative/ evidence/ frontend/lab/ frontend/artwork-v4/ frontend/v3/ frontend/v3-hd/ peers/
  interop/ tools/motion_r11/`. Nothing in those directories was modified.
- Linux only, with Chrome through a hosted browser. The Windows acceptance driver was not run.
- After the insurer submission, the closer's re-evaluation of SYN-DEMO-0002 was not run in the browser. The
  SYN-DEMO-0004 sample-upload intake was not exercised.


# Verdict Round 2 — integrity and review workflow

Base: `31755527f11e96e1e5860ef955f172e2b7f171a6` (`3175552`). The local `agentplace/round2` branch
contains the separate M1 checkpoint (`1b0cff8`, “Milestone 1: synthetic closing demonstration”);
Round 2 changes are cumulative and remain uncommitted. Nothing was pushed, merged, published or released.
The production dossier film/assets, institutional UI, deterministic Python engine, server-side
authorization, independent-approval rule, provenance, immutable versions and audit receipts remain in
place. `release_allowed` remains false; Verdict does not release a loan.

## Round 2 changes

- Kept the responsible next action visible independent of the current viewer, clarified the synthetic
  guide's case-specific workflow, and prevented automation from stacking a second proposal while an
  independent decision is pending.
- Made correction review show the values at proposal, the values currently on the case and the proposed
  values; formatted APR from the server evaluation; and grounded the approval result/reevaluation in
  server state rather than a front-end-only success message.
- Preserved missing hazard-binder evidence as `UNKNOWN` on the newly approved version. A correction
  creates a new immutable version and triggers re-examination; unresolved fee findings and the missing
  binder keep the case in `NEEDS CORRECTION` rather than implying release.
- Added closing-integrity regression coverage, request-scoped account-directory filtering, pending
  proposal visibility and related workspace/API updates. No production dossier assets were changed.

## Observed verification

- `CheckBuildStatus` after the source changes: 0 errors, 0 warnings; the runtime started and health passed.
- On the rebuilt Python environment: the closing-integrity and synthetic-demo modules passed (16 tests);
  agent security, worker/security and backend-repair modules passed (61 tests). Earlier post-rebuild runs
  also passed offline/durable automation (42), agent-security/workspace (31), and customer-onboarding,
  persistent-closing and approval-protocol tests (48).
- `tools/export_openapi.py --check`: exports match the application.
- Full JavaScript run: 34/38 passed. Four failures were `ENOENT` for the omitted sparse-checkout tree
  `peers/hazard_insurance/` (network manifest, bridge module and related manifests), not assertion failures.
- Hosted browser, synthetic `SYN-DEMO-0004`: Casey recorded a correction; Robin Approver independently
  approved it; the new v3 was re-examined. The examination showed the $495 zero-tolerance and $120
  cumulative failures, the $615 cure recorded, and hazard insurance `UNKNOWN` because no binder is on v3.
  The activity view showed `NEEDS CORRECTION`, approval recorded for v2, and “Chain verified” with all
  7 events checked. The audit view reported that every receipt links to its predecessor.
- Responsive overflow checks for the case UI measured no horizontal document overflow at 1280×800,
  768×1024 and 390×844. These checks concern the sampled UI, not every screen or viewport.

## Remaining verification limits

- The full `uv run pytest` suite and `tools/verify_release.py` acceptance driver were not completed in
  this sparse hosted checkout. Several unrelated directory-dependent tests and the full acceptance run
  were previously limited by excluded checkout paths or the 50-second command cap. The complete suite
  must be run from a full checkout with its browser prerequisites before any release decision.
- This patch does not authorize a merge, push, publication or release. `release_allowed` remains false.
- `README.md` and `QUICKSTART.md` now call out sparse hosted checkouts, missing-path `ENOENT` failures,
  and the need for a host-managed browser when working in a hosted session.
