# Cognizant Open Agentic Web — Phase One

> **Note added 2026-12-25.** This is the record of 19 December; the text below is unchanged. Since then:
> the work has been pushed to GitHub; a public demonstration is deployed at <https://verdict-closing.vercel.app>
> ([deploy/VERCEL.md](../deploy/VERCEL.md)); free AI models have answered in the chat through Kilo; and the server
> has a relay (`/v1/model-relay`) that forwards a signed-in workspace user's model requests with their own key.
> The public agent's chat still runs in the visitor's browser. Current state: [README](../README.md) and
> [KNOWN-LIMITATIONS](../KNOWN-LIMITATIONS.md).

Recorded 2026-12-19 by the Freebuff cloud implementation agent (this chat). Base commit
`5616ce237aca23d04e5c615ff8f8b0b737c5ce0f` on `main`; the milestone commit is local only and was
not pushed (this sandbox has no GitHub credentials).

## Pinned upstream

* Source: <https://github.com/cognizant-ai-labs/agentic-web>
* Pinned commit: `b33d11b22326668f030ab7496083980b0b6fc5db` (2026-12-18, "Merge pull request #283 from cognizant-ai-labs/regexp")
* Inspected: README, MVP spec, `conformance/` README, `how_it_works.md`, `criteria.mjs` and
  `check_site.mjs`, the Agentify Website skill (templates, `scripts/build_network.mjs`, `runtime/`),
  and the Neuro SAN network schema and `examples/guesthouse_agentified`.
* The official checker and runtime are used unmodified. `frontend/agent/runtime/` is a byte-identical
  copy of `skills/agentify-website/runtime/` at that commit.

## Fresh baseline before changes (base commit `5616ce2`)

| Gate | Command | Result |
| --- | --- | --- |
| Python | `uv run pytest --junitxml=var/baseline/pytest.xml` | **534 passed**, 2 warnings, 0 failed, 0 skipped (325.26 s) |
| JavaScript | `node --test tests/js/*.test.mjs` | **70 passed**, 0 failed |
| GitHub CI for `5616ce2` | [run `50442539198`](https://github.com/aaravjj2/Verdict/actions/runs/50442539198) | 5/5 jobs success (`showcase`, `docker`, `python-postgres`, `python-sqlite`, `javascript`) |
| Official checker, baseline files-only vs `http://127.0.0.1:8010/workspace/` | `check_site.mjs ... --files-only --json` | 19 file checks PASS, `site.https` WARN (loopback http), exit 1 because `--files-only` does not run the page. `evidence/cognizant-phase1/baseline-files-only.json` |
| Official checker, baseline full vs `http://127.0.0.1:8010/workspace/` | `check_site.mjs ... --json` | **FAIL (P1 `page.runs`)**: the generic driver pressed "Start an isolated session", no model request within 15 s and no key field; real-model request not made. `evidence/cognizant-phase1/baseline-full.json` |
| Environment sanity (unmodified upstream reference site) | `check_site.mjs http://127.0.0.1:8080/ --local-site --json` | PASS (25 PASS / 1 WARN loopback / 2 INFO / 0 FAIL). `evidence/cognizant-phase1/ref-check.json` |

The workspace `/workspace/` is an authenticated operational fixture, not a public agent site, so the
full baseline failure is expected and recorded, not "fixed" by weakening it.

## What Phase One adds

### 1. Public read-only agent site at `/agent/` (`frontend/agent/`)

* `agent-manifest.json` — one network `verdict_closing_desk`, front agent `closing_desk`,
  `llm_router` = Otari BYOK router (`https://api.otari.ai/api/v1`, `mock: false`), `allowed_peers` = the two
  simulated partner sites (see "Partner contact" below), `peer_policy.mode: "closed"`, `agent_mcp.available: false`, six `actions.agentTools`, action module
  `./site-actions.js`, bridge `./bridge/action-bridge.html`. No credentials.
* `verdict_closing_desk.hocon` → `verdict_closing_desk.network.json` — resolved by the pinned
  `build_network.mjs` (`--check` exits 0). Three authored agents (`closing_desk`,
  `evidence_reviewer`, `controls_reviewer`) plus six generated toolbox agents
  `website_<capability>`. Only `closing_desk` names partner URLs. The same build wrote `agent-mcp.json`,
  `.well-known/nsdeploy.json`, `.well-known/nsdeploy-agent.json` and `bridge/`. The bridge
  shares the same six reads with every site (`bridge-actions.js`) and no writes; see "Other sites asking Verdict".
* `links.json` — one network entry `verdict_closing_desk`.
* `site-actions.js` — reads the catalog from `GET /v1/public/capabilities` and registers only the six
  allow-listed capabilities, all `effect: "read"`. Each executes
  `GET /v1/public/cases/{case_ref}/{capability}` on the page's own origin with
  `credentials: "omit"` and `cache: "no-store"`. No write, approval, partner or model call exists in
  the module.
* `site.js`, `index.html`, `styles.css`, `favicon.svg` — boots the pinned runtime on `#agent-app` with
  `originUrl` = `/agent/` and the runtime's sandbox worker; shows the synthetic case list and
  capability list from the public read-only endpoints. No inline script; CSP-compliant. The landing
  page, the 3D identity and `/workspace/` were not changed.

### Amounts in the agent's answers (added 2026-12-24)

`figures.js` compares every dollar amount and decimal rate in an answer with what the read tools returned in the same
chat. The line under the answer says where each figure is from, or warns that it is in no record. It uses no model.
When the AI provider sends no answer, or stops part way, the chat says so, here, in the
workspace and on both partner sites (`workspace/js/agent/answers.js` and `peers/*/js/answers.js`, the same file).
Limits are in `KNOWN-LIMITATIONS.md`; the reasons are in `production/DECISIONS.md` D24. Tested with a scripted stand-in
for the model.

### Partner contact (added 2026-12-24)

Ask the desk what the insurer or title company must send, and `closing_desk` can ask Harborline
Insurance or Keystone Title & Escrow (both simulated) on their own origins.

* **The visitor agrees before each contact.** The card shows the site, its address and the question.
  Nothing is requested from the partner until then. `partners.js` removes the runtime's "Always
  allow" choice, so a second contact asks again.
* **Reads only, enforced by the page.** A partner's bridge also shares its submit action.
  `partners.js` never registers a partner action whose effect is not `read`, so no agent here can call it.
* **No case data is meant to leave.** The agent's instructions forbid case references, names, amounts and
  credentials in the question. That part is an instruction, not a code check: the visitor sees the first
  140 characters on the card.
* **No redirects.** The workspace's `spec-guard.js` also runs here, so a partner file that redirects to
  another origin is refused, and a malformed partner network is rejected before any model call.
* The partner's agent runs in the visitor's browser on the visitor's AI provider. The key is not sent to
  the partner.
* **The same contact without a model.** "Ask another company" (`ask-partner.js`) reads the partner's
  `agent-manifest.json`, opens its action bridge with the runtime's own client and calls its one shared
  read, after the visitor agrees. It never calls an action that writes.
* Locally, `tools/serve.py --demo` starts both partner sites itself, on ports 8082 and 8083 or on spare ones,
  with copies of their files that name this demo's address. `tools/serve_peers.py` serves the checked-in
  files, which answer only a page at `http://127.0.0.1:8010`.

### Other sites asking Verdict (added 2026-12-24)

* `bridge/bridge-actions.js` shares the six reads with `callerOrigins: ["*"]`. They return only synthetic cases that
  `/v1/public` already gives to any site (`Access-Control-Allow-Origin: *`), so nothing new is exposed.
* `/agent/bridge/action-bridge.html` is the only page any site may frame. The match is on the whole path. Before, any
  path containing `/bridge/` counted, so a partner origin could frame the sign-in page through an encoded `..%2f`.
* Harborline and Keystone use it: "Ask Verdict what it needs" (`peers/*/js/ask-lender.js`), after consent, without a model.
  Their own agents can also call Verdict's agent (`/agent/verdict_closing_desk`): the visitor agrees on a card each time,
  and the page keeps only Verdict's read actions (`peers/*/js/partners.js`). Tested with a scripted stand-in for the model.

### 2. FastAPI public read-only surface (`src/mortgage/api/public_site.py`, wired in `api/app.py`)

| Route | Purpose |
| --- | --- |
| `GET /v1/public/cases` | Synthetic public cases (`SYN-*`) in the public demo tenant with version, readiness and `release_allowed: false` |
| `GET /v1/public/capabilities` | Catalog of the six read capabilities with description, GET path and JSON Schema (`case_ref` enum of available synthetic cases); empty list and a reason when no demo data is configured |
| `GET /v1/public/cases/{case_ref}/{capability}` | One grounded read; `404` for an unknown capability or case, `405` for any non-GET method |

The six capabilities and their authoritative sources:

| Capability | Source (existing services only) |
| --- | --- |
| `get_case_status` | `gateway.get_loan_summary` → readiness, version, closing date, terms, cure credit, blockers, pending proposal count |
| `list_evidence_findings` | `gateway.list_open_findings` → latest evaluation findings with stored amounts and evidence ids only |
| `list_outstanding_evidence_requirements` | `queries.loan_tasks` + `queries.task_requirements` + latest evaluation evidence findings (`HAZARD_INSURANCE` → `INSURANCE_BINDER`); nothing sent |
| `explain_tolerance_findings` | `evaluations.get_evaluation` → TRID zero / 10% / cure, APR regular, finance-charge findings with stored amounts, rates and computed values; states the cure credit and finance-charge understatement are separate and never additive |
| `get_audit_summary` | `audit.load_chain` + `audit.verify_loan_chain` → valid, checked, head hash, first/last event hash, event-type counts only (no actor identities or payloads) |
| `get_review_authorization_status` | `queries.approvals` scoped to the loan → proposals, `PENDING_REVIEW` count, freshness, decision disposition, required approver role; no agent can approve |

Boundaries:

* **Synthetic demo tenant only.** The tenant comes from `synthetic_demo_manifest.tenant_id`
  (`tools/serve.py --demo`) or is `tenant-demo` when `demo_mode` is on (`tools/serve_demo.py`, tests).
  Showcase visitors' tenants (the hosted page reads one shared prepared set instead), workspace tenants and a manifest naming another tenant expose nothing; no demo
  data configured → empty cases/capabilities and `404` reads. Only the seeded cases are public: a case
  that a signed-in person creates in the same tenant is not listed and reads `404`. `case_ref` must match
  `^SYN-[A-Z0-9]+-[0-9]{4,}$`.
* **Read-only projection.** Each read uses a fixed unauthenticated `public-reader` principal scoped
  to the one synthetic loan; only read handlers are called. Responses omit internal `loan_id`,
  `allowed_actions`, document text and actor data, and always carry `synthetic: true`,
  `read_only: true`, `release_allowed: false`, `human_authorization_required: true`.
* **CORS and cache.** Public JSON responses send `Access-Control-Allow-Origin: *` and
  `Cache-Control: no-store`. Published agent files keep the existing `PUBLIC_AGENT_FILE_RE` CORS `*`.
* The server never calls a model and stores no key. The agent runs in the visitor's browser on the
  visitor's own key; the key goes only to the model router.

### 3. Tools and tests

* `tools/scripted_router.py` — deterministic test router (not a model) gained a public-desk script
  selected by the public site's `site_name`; workspace scripts are unchanged.
* `tools/public_agent_walkthrough.mjs` — optional Playwright walkthrough recorder (requires Chrome
  and `playwright-core`, neither is a project dependency).
* `tests/integration/test_public_site.py` — 6 tests: catalog/CORS/read-only, status/tolerance/findings,
  outstanding evidence from findings and tasks, bounded audit and review status, write/unknown
  refusals, closed without demo data (workspace, showcase, foreign manifest, manifest mode).
* `tests/js/public_agent.test.mjs` — 5 tests: manifest, resolved network and discovery files, runtime
  copy, action allowlist and execution against a stubbed fetch, CSP-safe page wiring.
* `docs/openapi.json`, `docs/openapi-workspace.json` regenerated with `tools/export_openapi.py`
  (`--check` reports "exports match the application").

## Verification after changes

Official checker (final run, after the loopback test-router origin was added to CSP for the separate
walkthrough; the first PASS run on default origins produced the same 25/1/2/0 counts):

```
MODEL_ROUTER_ORIGINS="https://api.otari.ai,https://eu.api.otari.ai,https://otari.ai,https://openrouter.ai,https://api.openai.com,https://api.anthropic.com,https://generativelanguage.googleapis.com,https://api.groq.com,https://inference.freepi.ai,http://127.0.0.1:8790" \
  uv run python tools/serve.py --demo --reset --port 8100

cd /workspace/chats/4c24d8f50d081df487170420
HOME=/workspace/homes/4c24d8f50d081df487170420 \
  node _upstream/agentic-web/conformance/check_site.mjs http://127.0.0.1:8100/agent/ \
  --local-site --json --chrome "$HOME/chrome-libs/chrome" --timeout 8000
```

**Result: PASS** (exit 0) — 28 checks: **25 PASS, 1 WARN, 2 INFO, 0 FAIL, 0 REVIEW**. Raw output:
`evidence/cognizant-phase1/checker-final.json`.

* `site.https` **WARN** — http on loopback is fine for testing; the published site must use https.
* `page.model` **INFO** — "The check skipped the real model request, since CONFORMANCE_OTARI_API_KEY is
  not set, so it didn't confirm that Otari accepts the page's requests."
* `page.asks` **INFO** — no action an agent can call is marked irreversible, so no confirmation was needed.
* Page driver: `reference`, path `key`, provider `otari`, model `alibaba/qwen3.8-flash`,
  `real_request: {made: false, status: null, fault: "no-key-set"}`.

Other gates:

| Gate | Result |
| --- | --- |
| Python focused (`tests/integration/test_public_site.py`, `test_operations.py`, `test_agent_security.py`, `test_synthetic_demo.py`) | 55 passed, 0 failed |
| JavaScript full (`node --test tests/js/*.test.mjs`) | 75 passed, 0 failed (70 baseline + 5 new) |
| `uv run python tools/export_openapi.py --check` | exports match the application |
| `build_network.mjs ... --check` | exit 0, generated files current |
| Public API samples (`evidence/cognizant-phase1/public-api-samples.json`) | 24 reads across 4 cases × 6 capabilities: HTTP 200, CORS `*`; 3 write attempts → 405; 4 unknown capability/case reads → 404 |
| Browser walkthrough (`evidence/cognizant-phase1/walkthrough/`) | 5 screenshots, `walkthrough.webm`, `walkthrough.json`: 17 browser GET reads (all six capabilities, all 200), 0 page errors, 1 expected 404 |

### Walkthrough model disclosure

No provider key exists in this environment (`CONFORMANCE_OTARI_API_KEY`, `OTARI_API_KEY`,
`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `GEMINI_API_KEY`,
`GOOGLE_API_KEY`, `FREEPI_API_KEY` all unset; no `.env` or `keys.env`). The walkthrough therefore
configured `tools/scripted_router.py` in the page's AI model settings (placeholder key
`scripted-test`). That is a **deterministic test router, not a model, with no inference**; every reply
starts with `[scripted test router, not a model]` and the runtime shows its own "peer used mock"
badge. The single console 404 is the runtime's `isPublishedMockRouter` probe to
`http://127.0.0.1:8790/agent-manifest.json`; the test router is not an agent site and answers 404.

## Remaining warnings and failures

* **Real model request not exercised** — `page.model` INFO; the missing item is a provider key
  (`CONFORMANCE_OTARI_API_KEY` for the checker, or a visitor key in the page settings). The BYOK
  request path is implemented and the checker's key-routing check (`page.key`) passes, but no real
  inference was made.
* **`site.https` WARN** — loopback http only; a public deployment must serve `/agent/`, the manifest
  and the runtime over https, with `PUBLIC_ORIGIN` set to that origin.
* **No irreversible action** — by design: read-only capabilities, so the checker has nothing to confirm.
* **Local commit only** — no push, no CI run for the new commit, no deployment.

## Handoff (Free-Pi / OpenCode / Antigravity / next session)

* Free-Pi, OpenCode and Antigravity run on the separate DevOS VPS and cannot edit this workspace.
  Push the local `main` commit through the connected GitHub app / the VPS credentials, then read
  `docs/COGNIZANT-PHASE-ONE.md` and `evidence/cognizant-phase1/`.
* To close the real-model gap: set `CONFORMANCE_OTARI_API_KEY` in the runner's environment (or enter
  a visitor key in the page's AI model settings on a running `/agent/` page) and rerun the exact
  checker command above. `page.model` should become PASS; no code change is expected.
* Deployment notes: mount the repo `frontend/` as today so `/agent/` is served as static files; the
  partner origins in its manifest and network files are rewritten by `tools/render_deployment.py`; keep the synthetic-only tenant gate; keep https in front.
* Phase Two (3D/cinematic work) has not started. Per the directive, run the FRMS visual process
  before touching the cinematic Three.js identity; this milestone left it untouched.
* Data note: `tools/serve.py --demo --reset` seeds SYN-DEMO-0001/0002 at v2 HELD, SYN-DEMO-0003 at
  v3 HELD with one `CORRECTION` proposal `PENDING_REVIEW`, and SYN-DEMO-0004 at v1 COLLECTING. The
  public capabilities report whatever the seeded database actually holds.
