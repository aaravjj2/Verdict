# Cognizant Open Agentic Web — Phase Two: Cross-Origin Peer Interoperability

> **Note added 2026-12-25.** This is the record of 19 December; the text below is unchanged. Since then:
> the work has been pushed to GitHub; the lender and both partner sites are deployed as a public demonstration
> ([deploy/VERCEL.md](../deploy/VERCEL.md)); free AI models have been used with the partner sites through Kilo; and
> the server has a relay (`/v1/model-relay`) that forwards a signed-in workspace user's model requests with their
> own key. Current state: [README](../README.md) and [KNOWN-LIMITATIONS](../KNOWN-LIMITATIONS.md).

Recorded 2026-12-19 on the public `main` base commit `323dcd2a98f2b04e89d9dc7fd927973d10e4f71d`.
All data is synthetic. The Three.js experience, the landing page and the financial rules were not changed.

## What this milestone adds

* **Separately served synthetic insurer.** `peers/hazard_insurance` keeps its own manifest
  (`agent-manifest.json`), network (`hazard_insurance_desk.network.json`), actions and bridge.
  `tools/serve_peers.py` now serves each peer on its own origin (`http://localhost:8082` for
  Harborline, `http://[::1]:8083` for Keystone Title), a Python static server
  with CORS and `no-store`. The lender workspace
  stays on `http://127.0.0.1:8010`. These are different origins, host names and ports.
* **Scoped, consented contact.** Desktop and mobile browser QA shows the workspace asks its human
  before it records a counterparty task, then shows the runtime consent card for Harborline with
  the exact request text (`Task <id> for loan SYN-B-0002: submit the INSURANCE_BINDER evidence it
  asks for.`). Declining the card sends **0 requests** to `localhost:8082`; the turn completes with
  "The user declined to contact localhost:8082." The card carries only the task id, synthetic loan
  reference and task kind; it contains no dollar amount, password, token, account, routing or
  borrower data.
* **Caller fetches and runs the peer.** After approval, the caller browser fetches
  `/agent-manifest.json`, `/hazard_insurance_desk.network.json`, `/links.json`, the bridge page and
  its runtime assets from `localhost:8082`, compiles the exact published network under its own
  policy and runs it in the caller browser. The execution inspector shows `hazard_insurance_desk`
  and `localhost:8082`. No provider key or lender credential is sent to the insurer origin.
* **Human authorization boundary stays intact.** The insurer's only write
  (`submit_binder_evidence`) still requires a confirmation window on Harborline's own origin. QA
  cancels that window; nothing is submitted. The reply carries the deterministic cancelled/unknown
  receipt ("Action window cancelled; action not started.").
* **Deterministic binder validation and fail-closed unresolved path.**
  `peers/hazard_insurance/evidence-validation.js` validates a record with no I/O, model or clock:
  binder status must be `BOUND`, `open_exception` must be empty, permitted fields must exist,
  amount fields must be non-negative integer minor units and `effective_date` must be ISO.
  `PortalStore.prepare` now uses this gate before offering fields. `SYN-B-0001` has the synthetic
  open exception `ROOF-CONDITION-REINSPECTION`; Harborline's page shows it as
  `UNRESOLVED · ROOF-CONDITION-REINSPECTION · no evidence sent`, and validation rejects it with no
  evidence fields. `SYN-B-0002` validates as `BOUND` with coverage `42000000` minor units.
* **$615 cure unchanged.** Browser QA uploads the synthetic Scenario A closing disclosure to
  `loan-demo-001` and checks that the Checks page still computes `$615.00`. The $615 cure and the
  separate $495 finance-charge understatement were not touched.

## Modified and added files

| File | Change |
| --- | --- |
| `peers/hazard_insurance/data/binders.json` | Add synthetic `SYN-B-0001` record with open exception |
| `peers/hazard_insurance/evidence-validation.js` | New deterministic binder evidence gate |
| `peers/hazard_insurance/index.html` | Show the insurer's synthetic policy records, including the unresolved one |
| `peers/hazard_insurance/js/portal.js` | Paint policy records and fail-closed status |
| `peers/hazard_insurance/js/store.js` | Use the evidence gate before offering evidence fields |
| `tools/serve_peers.py` | Python static peer server with CORS |
| `tests/js/phase2_interop.test.mjs` | New Phase Two JS tests (5) |
| `tools/verify_phase2_browser.mjs` | Real-browser desktop/mobile verifier with screenshots and video |
| `evidence/interop/phase2-browser/` | Screenshots, `phase2-browser.json`, desktop and mobile WebM clips |

## Verification results

* **New Phase Two JS tests:** `node --test tests/js/phase2_interop.test.mjs` — **5 passed, 0 failed**.
  They cover separate-origin manifest/network/action publishing, caller-side compilation and
  policy, refusal of an undeclared origin before any request, denial with zero peer contact and no
  borrower context, deterministic evidence validation and the unresolved exception failing closed.
* **Existing JS suite:** `node --test tests/js/*.test.mjs` — **80 passed, 0 failed** (75 baseline + 5 new).
* **Browser QA (real Chrome via Playwright):** `tools/verify_phase2_browser.mjs` — **PASS on desktop
  (1440×900) and mobile (390×844)**, exit 0. Evidence:
  `evidence/interop/phase2-browser/phase2-browser.json`, five screenshots per profile, and
  `desktop-interaction.webm` / `mobile-interaction.webm`. The verifier uses the deterministic
  `tools/scripted_router.py` (a TEST router, not a model, no provider key) and shows no paid
  provider requests.
  * The verifier fixes that made the real flow pass: wait for the insurer's asynchronously painted
    records, wait for the turn's `data-turn-active` to return to `false` before treating a new bot
    bubble as the final answer, confirm the workspace task dialog (it contacts no peer), and cancel
    the insurer action window with its actual `data-d=cancel` button instead of a nonexistent
    `decline` button.
* **Python compile check:** `python -m compileall -q src tests tools` — exit 0.
* **Existing Python suites:** `pytest tests/unit tests/integration` — **540 tests: 539 passed, 1
  pre-existing failure, 0 errors, 0 skipped** (JUnit XML: 234.5 s). The failure is the unchanged
  Hypothesis test `tests/unit/test_arbiter.py::test_property_apr_monotonic_in_prepaid_charges`,
  which generates a schedule whose payment exceeds the solver's 100%/month upper bound
  (`af=1000000`, `extra=992000`). It is unrelated to Phase Two and was not changed.

## Limits and things not verified

* **No real model was called.** The browser verifier used the deterministic scripted TEST router
  (`http://127.0.0.1:8790/v1`, model `neuro-san-mock-scripted`), with no provider key. A real
  provider run is not verified here.
* **Submission was not completed in browser QA.** QA deliberately cancels Harborline's own
  confirmation window to prove the human boundary; it does not assert a successful binder
  submission through the window. The unit tests cover the validated field shape, and existing
  workspace tests cover the bridge origin rules.
* **No public deployment.** Everything ran on loopback origins over HTTP.
* **Environment deviation.** The project declares Python `>=3.13`; this sandbox had Python 3.12.3
  only, so Python checks ran under 3.12 with `PYTHONPATH=src` and dependencies installed from the
  lockfile versions. `uv` was not available. Chrome and `playwright-core` were installed outside the
  repository for QA, with missing system libraries extracted locally; no project dependency changed.
* **No push.** The commit is local only. Pushing to GitHub needs explicit approval.
