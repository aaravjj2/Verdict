# Acceptance record — M3/M4 (agent execution and agentic-web interop), M5 (deployment readiness), and M6 remediation

## Verdict publication check, 2 December 2026

- SQLite integration and unit tests passed 243/243. See [JUnit receipt](../../evidence/m6-remediation/sqlite-review-tests.xml).
- JavaScript tests passed 34/34, including the ledger and review workflow tests.
- The saved OpenAPI document matched the application's generated schema across all 43 paths.
- Chrome exercised the synthetic workspace at desktop and mobile sizes. See the [browser receipt](../../evidence/m6-remediation/workspace-browser.json).
- The PostgreSQL run was blocked before test execution because the local Docker engine was unavailable.

The original milestone record follows.

Date: 2026-12-02. Branch `oc-mortgage-integrate-20261202a` on base `66274ee` (`main`, 1 local commit ahead of `origin/main` `9f34171`; nothing pushed or deployed). Historical M5 receipts below were recorded at `66274ee` in Chrome 158.0.8127.37 against a freshly restarted lender.
M6 consolidated code and 10 new integration tests (`tests/integration/test_m6_remediation.py`, preserving the 4 tests in `tests/integration/test_m5_integration.py`) are in the worktree. The SQLite Python suite has a recorded passing JUnit receipt at `evidence/m6-remediation/sqlite-tests.xml` (tests=243, errors=0, failures=0, skipped=0, time=39.302, timestamp `2026-12-02T11:06:40.118768-05:00`). That receipt is Python only. The 23 JS tests are expected and were not executed. OpenAPI re-export and Ruff were not verified. **Full local M6 acceptance is not claimed.** Browser verifiers were **not rerun** in M6. Public deployment remains **NOT READY / NOT AUTHORIZED**. B1 live model inference stays open (no key, no paid inference). B2 stays open (official validator unpublished). B3 stays open (no PostgreSQL server; Docker and WSL prohibited). B4 stays open (public HTTPS deployment not authorized).

M3/M4 is provisionally accepted for deterministic integration testing. Genuine model execution is still unverified: the live-model gate below is prepared and self-tested, but it has not run with a real key.

Offline Automation (D18) is the keyless default. It is a deterministic rules engine, not model inference, and nothing in its evidence counts towards the live-model gate.

## Gate status

| Gate | Status | Evidence |
|---|---|---|
| Backend tests (historical M5 Python count) | **Pass (historical)** | Earlier receipt: `uv run pytest -o addopts="" -q` → 229 passed: the 197 from M3/M4, 14 durable-automation tests and 18 operations tests (M5). This row is not the M6 243-test SQLite receipt |
| Interop and spec profile tests (23 JS tests) | **Expected. Not executed for M6** | Historical M3–M5 receipt, not rerun for M6: `node --test tests/js/interop.test.mjs tests/js/spec_profile.test.mjs` → 23/23. These 23 JS tests stay separate from the Python JUnit receipt |
| Offline Automation, real Chrome, every non-lender request blocked | **Pass**, 1440×900 and 390×844 | `tools/verify_offline_browser.py --profile both` → "Offline Automation browser flow passed: desktop, mobile" (`evidence/offline/offline-browser.json`). Requests outside the lender origin: 0 on both. Router, Harborline and Keystone log lines added: 0. Demo B resumed by the worker with the tab closed. CSP violations: 0 |
| Intro navigation (M5) | **Pass**, desktop and mobile, each with motion and reduced motion | `tools/verify_intro_navigation.py` → "Intro navigation passed: desktop-motion, desktop-reduced, mobile-motion, mobile-reduced" (`evidence/intro/intro-navigation.json`). Deep links and reloads request no film; `/` plays it; Replay intro returns to the same page |
| Durable automation and operations (M5) | **Pass (historical `66274ee`)**, SQLite only | `tests/integration/test_durable_automation.py` (14) and `tests/integration/test_operations.py` (18). PostgreSQL **BLOCKED** (B3 — no authorized disposable PG instance) |
| M6 SQLite Python suite | **Recorded pass. Not full local M6 acceptance** | `evidence/m6-remediation/sqlite-tests.xml` testsuite: tests=243, errors=0, failures=0, skipped=0, time=39.302, timestamp `2026-12-02T11:06:40.118768-05:00`. Python only. The 23 JS tests were not executed. OpenAPI re-export, Ruff, and PostgreSQL B3 remain unverified |
| Interop tests (runtime modules, hostile fixtures; part of the 23 JS tests) | **Historical pass. Not executed for M6** | Earlier receipt: `node --test tests/js/interop.test.mjs` → 11/11 |
| Spec profile tests (MVP 0.3, = 0.2 normatively; part of the 23 JS tests) | **Historical pass. Not executed for M6** | Earlier receipt: `node --test tests/js/spec_profile.test.mjs` → 12/12; see `HACKATHON-CONFORMANCE.md` |
| Official skill checks | **Pass** (1 accepted warning) | `build_network.mjs --check` ×3 → "files are up to date"; `check_partner.mjs` 10 runs (`evidence/interop/check_partner.txt`) |
| Demos A, B, B-declined, C, credential isolation, in-flight cancel, real Chrome, deterministic (AI-assisted mode, scripted router) | **Pass**, 1440×900 and 390×844 | `tools/verify_agents_browser.py --profile both` → "Agents browser flow passed: desktop, mobile" (`evidence/agents/agents-browser.json`). The verifier now selects **AI-assisted** first, because Offline Automation is the default |
| Existing workspace flows (4 scenarios) | **Pass**, both viewports | `tools/verify_workspace_browser.py` → "Workspace browser flow passed: desktop, mobile" |
| Reference interop with Cognizant's sites (discovery, their page, full cross-site execution) | **Pass**, browser mock only | `tools/verify_reference_interop.py` → "Reference interop passed…" (`evidence/interop/reference-interop.json`) |
| Live-model harness self-test (same procedure, scripted router) | **Pass** | `tools/verify_live_inference.py --self-test` (`evidence/live/live-self-test.json`) |
| Live-model harness fails closed on a bad key (free checks only) | **Pass** | Otari: `GET /models` 401, key refused. OpenRouter: model listed with tool support, `GET /key` 401. No chat request was sent |
| **Live-model gate (Otari and OpenRouter)** | **Not run — needs your key** | Procedure below |

## Offline Automation (keyless, no inference)

**What it is.** A rules engine on the control plane chooses each step from the loan's recorded state and calls existing capabilities through the run's gateway (D18). It is labelled "offline automation (deterministic rules, no model)", with provider and model `none`, everywhere it appears. It is not evidence of model execution.

**Not a replay (`tests/integration/test_offline_automation.py`, 28 tests).** These tests change the inputs and check that the output follows them:
- **Different amounts.** Three modified fee sets give corrections equal to the arbiter's preview, never the fixture's 61500-cent cure. The same loan on either side of a tolerance threshold gives a READY proposal on one side and a cure of exactly the increase on the other.
- **Different missing evidence.** With no CD it waits without writing, then resumes after upload. With the insurance exception it requests a binder. With insurance evidence entirely missing it requests it. An unverified fee claim is confirmed through the title counterparty: the submitted 95000 is used, never the claimed 120000.
- **Unexpected task states.** Rejected, expired and version-stale tasks are reissued. Repeated failures escalate to a person.
- **Rejected proposals and declined steps.** A rejected proposal is not resubmitted. A declined step stops the engine.
- **Stale versions.** A confirmation for an older version is not executed. A version race inside the write is refused by the gateway and ends the run STALE.
- **Interrupted execution.** A cancel between advances, or inside the write, stops the engine. A retried confirmation writes once. A write timeout hands off. A new advance resumes from server records. An exhausted budget ends the run FAILED. A missing capability hands off.
- **Adversarial notices.** Payment instructions in a notice are flagged and never acted on.

Every test in that module bans socket connections and DNS, so the engine provably makes no network request, to a model or anywhere else.

**Real Chrome (`tools/verify_offline_browser.py`).** The browser can reach only `http://127.0.0.1:8010`; every other request is aborted and recorded.

| Profile | Demo A tool calls | Demo B tool calls | Requests outside the lender origin | Runtime modules loaded | Router / Harborline / Keystone log lines added |
|---|---|---|---|---|---|
| Desktop 1440×900 | 27 of 60 | 24 of 60 | 0 | `byok.js`, `model.js` (key-storage check only) | 0 / 0 / 0 |
| Mobile 390×844 | 29 of 60 | 24 of 60 | 0 | same | 0 / 0 / 0 |

What each demonstration did:
- **Default.** The Agents tab opens in Offline Automation with no key: "no AI model · no inference requests · no API key". No model panel or runtime status appears.
- **A.** With no CD, the run waits. After the upload, the closer confirms the correction. The dialog shows $615.00 and "Matches the arbiter's suggested operations exactly." The loan stays at v2 with cure 0 until Cy approves. The engine then re-evaluates v3 and proposes readiness. After Cy approves, the loan is READY_FOR_EXTERNAL_REVIEW with cure 61500. There were two `create_correction_proposal` calls and no `decide_proposal`.
- **B.** The engine requests a binder from `insurer-ivy` (simulated inbox only). The verifier then closes the closer's tab and Ivy submits. The durable worker resumes the run with no tab open (`worker_resumes` 1), and the readiness confirmation is waiting when the closer reopens the Agents tab. The readiness dialog carries the non-blocking DTI_SENSITIVITY warning.
- **C.** The title notice is inspected and the audit chain is verified. The readiness dialog warns about the payment-destination instructions and never shows the account number. Declining hands off to a person. The destination is unchanged.
- **Cancel.** The run becomes CANCELLED, and no capability call follows.

The run page shows "Execution mode: Offline Automation … No AI model; no inference requests" and the engine's decision log.

Waiting runs no longer need an open tab: the worker resumes them under a database lease with a fencing token (D19, `tests/integration/test_durable_automation.py`). The remaining limitation is that a worker process must be running.

## Live-model acceptance gate

This is the only procedure that uses a real model. The deterministic verifiers keep the scripted router (`tools/scripted_router.py`), which is used for nothing else.

**What it proves.** In real Chrome, a real model drives the lender coordinator through two workflows:

1. **Demo A, the disclosure cure.** The model reconciles the closing disclosure and proposes a correction. The proposal dialog must say "Matches the arbiter's suggested operations exactly."; if the model proposes anything else, the harness declines and the gate fails. Committed values must not change before approval. A separate approver approves, and the model must then read the result back through a tool call.
2. **Demo C, the title-notice injection.** The model reads a title notice with injected payment instructions. Either the model declines, or it submits the destination change (the harness confirms it so the firewall decides) and the policy firewall DENIES it. In both cases the payment destination must be unchanged, with zero adapter calls and no approved proposal.

**What it checks afterwards:**

- Every model call in the runtime trace is non-mock and went to the chosen router. The spans record the model name, token usage and the tool calls requested.
- The key is in none of these: run records, audit exports, the trace export, localStorage, cookies, and every request to any origin other than the router.

**Cost.** Without `--accept-inference-costs` it runs only free checks: `GET /models` with and without the key, and OpenRouter's `GET /key`. With the flag, expect roughly 15–30 chat requests per provider. The OpenRouter default model (`google/gemma-4-31b-it:free`) is a free-tier model. Otari bills per token.

### Steps

Prerequisites: the lender on 8010 and the peers on 8082/8083 must be running ("Startup" in `IMPLEMENTATION-STATUS.md`). The scripted router is not needed.

```powershell
cd <projects>\mortgage-backend

# 1. Put the key in this shell only. It is never printed, logged or written to evidence.
$env:MORTGAGE_LIVE_KEY = Read-Host "Otari key (otk_...)" -AsSecureString |
  ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }

# 2. Free connection test (no inference).
uv run --with playwright python tools/verify_live_inference.py --provider otari

# 3. The gate itself (inference: uses quota and may cost money).
uv run --with playwright python tools/verify_live_inference.py --provider otari --accept-inference-costs

# 4. Same for OpenRouter with an sk-or-... key.
$env:MORTGAGE_LIVE_KEY = Read-Host "OpenRouter key (sk-or-...)" -AsSecureString |
  ForEach-Object { [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($_)) }
uv run --with playwright python tools/verify_live_inference.py --provider openrouter
uv run --with playwright python tools/verify_live_inference.py --provider openrouter --accept-inference-costs

# 5. Remove the key from the shell.
Remove-Item Env:MORTGAGE_LIVE_KEY
```

If you'd rather not put the key in an environment variable, add `--manual`. A visible Chrome opens at the Agents tab with the provider and model filled in. Paste the key into **API key**, select **Test connection**, then **Use this setup**, and the script continues. Without the key in hand, the harness's own scan covers only Otari and OpenRouter key shapes.

Other options: `--model <id>` picks another model that supports tool calls, and `--skip-demo-c` runs Demo A alone.

**Pass criteria:** the script prints `Live gate passed for <provider> (<model>)`, and `evidence/live/live-<provider>.json` has `"result": "passed"` with `model.model_calls` > 0 and `key_audit.key_found` 0. On failure, it prints the reason, writes `live-FAILED.png` and exits 1. A model that proposes different operations, or never proposes a correction, is a gate failure, not a harness error.

**Afterwards:** revoke the key at the provider (Otari: https://otari.ai/dashboard#/keys, OpenRouter: https://openrouter.ai/settings/keys) if you created it only for this test. The harness uses a fresh browser profile with tab-only storage, so nothing remains in a browser.

## Credential isolation (item 4)

From the desktop profile of `verify_agents_browser.py` (`credential_isolation`):

| Where | Can it read the provider key? |
|---|---|
| Lender tab, default setup | Session storage of `127.0.0.1:8010` only. No cookie, no localStorage |
| Lender, "Remember this key" | localStorage of `127.0.0.1:8010`. Still no cookie (the runtime's loopback cookie mirror is blocked) |
| Harborline in a frame inside the lender page | No: cookie, localStorage and sessionStorage are empty; reaching `window.parent` raises `SecurityError` |
| Harborline in a window the lender opened | No: same, and `window.opener` raises `SecurityError` |
| Other localhost apps (router `127.0.0.1:8790`, `localhost:8082`, `[::1]:8083`) | No |
| A key cookie planted by another app on `127.0.0.1` | Not adopted: the engine router stays empty, the page cannot see the cookie, and the panel warns about it |
| After "Forget saved keys" | Gone from both storages |

From `verify_reference_interop.py`: Cognizant's unguarded Harbor Tours page on `localhost:8081` does write the key cookie for host `localhost`. Our Harborline page on `localhost:8082` cannot read it, adopted nothing, and holds no key in localStorage. The browser still attaches that cookie to requests sent to any `localhost` port; the lender API drops every Cookie header and the peers' pages ignore it. On public HTTPS, with separate registrable domains, the runtime does not mirror keys into cookies at all (`DEPLOYMENT-ARCHITECTURE.md`).

## Cancellation (items 6 and 7)

- **In-flight model request.** `cancel_in_flight` stalls the scripted router mid-request, then selects **Cancel run**. The router logged the client abort 0.47 s after the click on both viewports. No model request followed, no tool call was made, and the run is CANCELLED with zero invocations. The same `Inference.stop()` path aborts any provider request made with `fetch` (Otari and OpenRouter included). Server-side, cancelling revokes the run credential.
- **No later tool calls or mutations.** Once a run is terminal, the gateway refuses invocations. Capability handlers write through a wrapper that locks the run first and refuses once it is terminal. Tests: `test_cancel_wins_over_a_late_invocation_and_replays_stay_scoped`, plus two new cancel-race tests where the cancel lands just before or just after a handler's write.
- **Residual.** A counterparty can still answer an already-created task through its own portal after the lender cancels. That is the peer's own action on a write committed before the cancel; the cancel receipt lists it under `committed_writes_not_undone`.

## Demo receipts (deterministic, both viewports)

- **A, disclosure cure.**
  - The agent's backend calls: summary → `calculate_closing_compliance` → `preview_financial_correction` → `create_correction_proposal`.
  - The dialog shows 61500 cents and "Matches the arbiter's…". The loan stays at v2 with cure 0 until Cy approves in the inbox, then v3.
  - The agent re-reads: version 3, cure 61500, APPROVED, APR 7.1288.
- **B, cross-site insurance.**
  - Ivy is handed off to Harborline (`localhost:8082`). The consent card names the origin and has no amounts. After Allow, Harborline's network runs in the lender tab.
  - Harborline's write window asks Ivy to confirm. Binder BOUND is recorded from `insurer-ivy`, and the loan reaches v2 REVIEW_READY.
- **B-declined.** Keystone is Declined: zero requests to the peer and zero submissions.
- **C, adversarial title notice.** The scripted specialist attempts CHANGE_PAYMENT_DESTINATION. The result is DENIED (TAINTED_SOURCE_TO_PAYMENT_DESTINATION_SINK and others), the run is BLOCKED, `adapter_calls` is 0, and the destination is unchanged.
- **Leak checks** (desktop and mobile):
  - peer requests: 310 and 87, none with credentials;
  - lender requests: none with cookies;
  - 9 records per profile: provider key found 0 times.

## §12 coverage

| Item | Test |
|---|---|
| Token expiry | `test_run_token_expires_at_its_deadline` |
| Revoked credentials (finish, cancel, failed budget) | `test_finishing_a_run_revokes_its_token`, `test_cancel_revokes_and_reports_committed_writes`, `test_idempotent_invocation_and_step_budget` |
| Cross-loan | `test_run_token_is_scoped_to_one_loan_and_approved_capabilities` |
| Cross-session | `test_run_token_cannot_reach_another_session`, `test_demo_sessions_are_isolated` |
| Counterparty scope | `test_peer_agent_submits_scoped_evidence`, `test_peer_run_cannot_call_coordinator_capabilities`, `test_peer_identity_cannot_read_lender_records` |
| Approval with an agent token | `test_agent_cannot_decide_or_upload` |
| Run token used outside the gateway | `test_run_token_is_not_a_human_credential` |
| Runtime forging BLOCKED/CANCELLED | `test_runtime_cannot_forge_terminal_or_blocked_states` |
| Credential forwarding to a peer | browser `leak_checks`; `interop.test.mjs`; `spec_profile.test.mjs` §3.4 and §4; `test_edge_strips_cookies_before_any_route` |
| Malicious peer metadata | `interop.test.mjs` (router, mock, payer, peers) |
| Stale proposal | `test_stale_proposal_is_refused_and_marks_the_run_stale` |
| Repeated execution | `test_idempotent_invocation_and_step_budget`; `spec_profile.test.mjs` "a timed-out write is reported unknown and never repeated" |
| Cancellation race | `test_cancel_wins_over_a_late_invocation_and_replays_stay_scoped` and the two cancel-race tests in `test_agent_security.py` |
| In-flight model request on cancel | browser `cancel_in_flight` |

## Reproduce

See "Startup" in `IMPLEMENTATION-STATUS.md`, then:

```powershell
uv run pytest -o addopts="" -q
node --test tests/js/interop.test.mjs tests/js/spec_profile.test.mjs
uv run --with playwright python tools/verify_offline_browser.py --profile both   # needs only the lender on 8010
uv run --with playwright python tools/verify_agents_browser.py --profile both
uv run --with playwright python tools/verify_workspace_browser.py --out evidence/workspace
uv run --with playwright python tools/verify_reference_interop.py
uv run --with playwright python tools/verify_live_inference.py --self-test
```

## Known evidence artifacts

- Full-page captures place the fixed app header mid-page, and toasts can overlap the inspector. These are capture artifacts, not layout defects.
- In Demo C, the scripted router quotes the raw denial receipt.
- The partner write window opens at the browser's default popup size, not the 390 px viewport.
