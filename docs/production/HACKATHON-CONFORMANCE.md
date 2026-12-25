# Agentic-web conformance matrix

Reference application only. No commercial validation, customers or LOS integrations are claimed.

## Sources

| Source | Revision | License | Local copy |
|---|---|---|---|
| agentic-web repository (spec, `skills/agentify-website`, examples) | `1bf8022e00ad86284caf13094799be49f0708112` (2026-11-30) | Apache-2.0 | `var/upstream/agentic-web` |
| Minimum Viable Specification for a Worldwide Agentic Web | MVP Profile 0.3, 18 Nov 2026 (`docs/worldwide_agentic_web_mvp_spec.md` at `a0ceda3`, unchanged at `1bf8022`); discussion #54 treats 0.2 submissions as equivalent. Profile 0.2 (`fd872b9`, 10 Nov) differs only editorially: the version line, two links (SharePoint → GitHub) and three typos. No normative clause changed, so one test set covers both | Apache-2.0 | same |
| nsdeploy | `71b5037746a5b40e8c096a098e2ecaf8ad1f6adf` (2026-11-24) | Apache-2.0 | `var/upstream/nsdeploy` |
| Browser runtime | the skill's `runtime/`, copied unchanged: `1bf8022` in `frontend/workspace/runtime`; `b33d11b` in `frontend/agent/runtime` and, since 2026-12-24, `peers/*/runtime` (`DECISIONS.md` D23) | Apache-2.0 (`runtime/LICENSE.txt`) | — |

**Offline Automation is outside this matrix.** The keyless default (D18 in `DECISIONS.md`) is a deterministic rules engine on the lender's control plane. It loads no agent network, calls no partner site and makes no model request, so it is not an agentic-web execution and no row below relies on it. Every agentic-web result here comes from AI-assisted mode: the browser runtime, the coordinator network and partner sites, on the scripted router or the runtime's mock.

**No official validator is published.** Nothing here claims an official validator passed. The checks below are the skill's own scripts (`build_network.mjs --check`, `check_partner.mjs`), our tests, and real-Chrome runs.

**Our three sites agreeing is not proof of interoperability.** All three run copies of the same runtime and were written by the same team. We have since tested against Cognizant's own reference sites (next section). Their sites and networks were written independently, but **the runtime code is not independent**: their pages and ours run the same skill runtime. No independently implemented runtime has been tested.

## Reference interop: Cognizant's sites

Cognizant's unmodified example sites from `examples/` at the pinned `1bf8022` are served by the skill's own `serve_site.mjs` (`tools/serve_reference.py`, which refuses to start if the checkout differs from the pin): Tidewhistle Guesthouse on `http://127.0.0.1:8080` and Marrow Point Harbor Tours on `http://localhost:8081`. Their own link to Little Oven Pizza resolves to `http://[::1]:8083`, our Keystone. Three levels, kept apart:

| Level | What was done | Result |
|---|---|---|
| **1. Public discovery compatibility** | The official `check_partner.mjs`, both directions: their two sites checked from our lender and lab origins, and our lender, Harborline and Keystone checked from theirs (`evidence/interop/check_partner.txt`, 10 runs). In-page CORS fetches in Chrome of each side's manifest and network from the other side's page | 9 of 10 exit 0. The tenth, `[::1]:8083/little_oven_pizza`, exits 1: "The manifest lists no network named "little_oven_pizza" … It lists: title_escrow_desk." That is the correct result, since their link points at a port that is ours. All in-page fetches 200 |
| **2. Their page, a real visitor** | In Chrome on Harbor Tours' own page: settings set to the runtime's built-in mock (`browser://mock`) with a placeholder key; ask "Where can we stay nearby?"; consent Allow for the guesthouse | Harbor Tours' agent ran; the guesthouse network ran in their page; their link to `[::1]:8083/little_oven_pizza` failed with "No published network named 'little_oven_pizza' … refusing to run a different network" |
| **3. Full cross-site execution, our caller** | Our lab caller (`interop/reference_caller/`, a labelled test harness on `127.0.0.1:8086`, built with the skill's `build_network.mjs`) links to `http://127.0.0.1:8080/tidewhistle_guesthouse` and runs it in Chrome | Their guesthouse network ran in our page, and its own nested link to Harbor Tours ran too. The cycle back to the guesthouse was skipped ("already visited in this request"), the Pizza link failed the exact-match rule, and the second Pizza attempt hit the per-peer budget. Consent came before every contact. No request went to any model provider |

All three levels ran on the runtime's built-in mock model, labelled "MOCK LLM — no real model". They prove discovery, consent, loading, exact-name resolution and composition limits between independently written sites. They do not prove that a real model can use their tools.

**Not done: their site calling our network.** It would need their allowlist edited to name our origin. They publish closed peer policies, and editing their files would no longer test their site. Our lender network (closed `allowed_peers`, lender-only bridge actions) was not run from their page. Discovery of our files from their origin was checked (level 1).

`tools/verify_reference_interop.py` reproduces levels 1–3 and writes `evidence/interop/reference-interop.json` with screenshots.

### nsdeploy vs the skill runtime

`git diff --no-index nsdeploy/runtime skills/agentify-website/runtime` shows 19 files, +1985/−116. The skill's runtime is nsdeploy's runtime, modified. This application **depends on capabilities that upstream nsdeploy `71b5037` does not have**:

- `website_*` model tools gated by the manifest's `actions.agentTools` and `websiteToolRefusal` (`runner.js`). Our lender tools are exposed this way.
- `confirmsInWindow` partner writes, which skip the caller's dialog and confirm in the partner's own top-level window (`actions.js`, `action-transport.js`). Both peers' submit actions use it.
- A partner network capped at the caller's model and step limit (`engine.js` `callerModel` and `callerMaxSteps`; `runner.js` `Math.min`).
- Tighter composition budgets: 4 remote calls, 1 per peer, 24 agent calls, 90 s (upstream: 12, 3, 48, 180 s).
- The publisher-funded router path, which never sends the visitor key to it. It's unused here.
- Trusted Types for the sandbox worker, OpenRouter/Otari connect flows, Gemini tool-call slots, and the in-use line.

These sites would not run as-is on upstream nsdeploy `71b5037`.

## Stage One vs optional

The spec has no section named "Stage One". This matrix counts as **Stage One** the spec's §6 "MVP Interoperability Checks" plus the §2–§5 MUSTs those checks exercise. **Optional** means §7 extensions and the parts the spec marks optional, such as coded-tool bundles and digests.

## Where a visitor can see it

Most rows of the matrix below were first shown on `/workspace/`, which no page links to. The pages a visitor does reach show the same checks. Rows marked "Stack" or "Local" were seen in Chromium on 24 December 2026, on one machine. "Stack" is the container setup over HTTPS with three separate host names; "Local" is `tools/serve.py --demo`, with each site on its own local address. The AI model was a scripted stand-in throughout.

| Spec §6 check | Page | Seen |
|---|---|---|
| Two or more agents, a manifest, public files | `/agent/` (three agents) and both partner sites | Local: Cognizant's site checker passes on all three. It skips the real model request without a key, and it was not run on the stack, whose certificate is locally made |
| The site's default router and a real model | `/agent/`, AI model settings | **Not shown.** No provider key yet |
| An internal agent uses a grounded capability | `/agent/`: the front agent asks a specialist, which reads the server | Stack: the answer quotes the server's amounts, and the page checks them |
| After approval, run a named partner network | `/agent/` asks the insurer; each partner site asks Verdict | Stack: after **Allow**, the other site's agent answers. Local: after **Decline**, no request is made |
| The partner never gets the key | all three sites | Stack: the key went to the model provider's address only |
| Private context stays home | the consent card | By its code, the card shows the first 140 characters of the question. That the question holds no case details is an instruction to the model, not something the page enforces |
| Invalid, cyclic, over-budget or refused partners stop | no page; `tests/js/interop.test.mjs`, `tests/js/spec_profile.test.mjs` | Tests pass |

## Stage One

| Requirement | Source (spec 0.3 @ `1bf8022`) | Path | Test procedure | Observed result | Limitation |
|---|---|---|---|---|---|
| Publish a network of two or more agents and a manifest | §6 bullet 1, §2.1, §3.3 | `frontend/workspace/closing_coordinator.hocon` → `.network.json`, `agent-manifest.json`, `links.json`, `.well-known/` | `node build_network.mjs <hocon> --check` for all 3 networks (`evidence/agents/conformance-checks.txt`) | Lender: 4 agents (front + 3 specialists), files up to date. Peers: 1 agent each, up to date | Served over **http on loopback**, not "an ordinary HTTPS web host" |
| Manifest and network retrievable cross-origin with CORS | §3.3, §3.4 | `EdgeHeaders` in `src/mortgage/api/app.py`; `tools/serve_peers.py` for the peers | `check_partner.mjs` against all three origins (`evidence/agents/check_partner.txt`); pytest `test_public_agent_files_are_world_readable_and_the_api_is_not` | All OK; public files `ACAO: *`; the API gives ACAO only to the configured peer origins | — |
| Public artifact requests carry no private credentials | §3.4 | `EdgeHeaders` (drops Cookie); browser leak checks | `verify_agents_browser.py` `leak_checks`; pytest `test_edge_strips_cookies_before_any_route` | No requests to the peers carried Authorization, Cookie, run token or test key (last run: 166 requests to the peer origins on desktop, 86 on mobile) | — |
| Run in the browser with the site's default router and model | §6 bullet 2, §4 | manifest `llm_router` = Otari `https://api.otari.ai/api/v1`; model `alibaba/qwen3.8-flash` | Live run with a real key | **Not demonstrated.** No usable inference credential is available (blocker B1) | Only the deterministic scripted router has been exercised |
| BYOK: user selects router, model and key | §4 | the workspace's AI model panel (`js/agent/model-setup.js`: provider, router, model, key, "Test connection", "Use this setup", "Forget saved keys") | `verify_agents_browser.py` `configure_inference` with the scripted router and a placeholder key; `verify_live_inference.py` free stage against real Otari and OpenRouter with invalid keys | Selection works and requests go only to the chosen router. Both real providers refuse a bad key with 401, and the panel reports it | No real key yet: the router has only been the **test router, not a model** |
| Internal agent plus a grounded capability via MCP or a site action | §6 bullet 3 | `frontend/workspace/site-actions.js` → `/v1/agent-runs/{id}/invocations` → `src/mortgage/gateway.py`; `/mcp` | Demos A–C in real Chrome; pytest `test_mcp_endpoint_with_official_client` | Front agent → specialist → backend tools; amounts come from backend receipts (cure 61500, finance charge 49500) | Model turns are scripted (B1) |
| After approval, load an exact named peer network and run it locally | §6 bullet 4, §3.2 | `counterparty_coordination` tools `http://localhost:8082/hazard_insurance_desk`, `http://[::1]:8083/title_escrow_desk` | Demo B (consent Allow → Harborline network runs in the lender tab → partner window submit) | Binder BOUND recorded from `insurer-ivy`; loan v2 REVIEW_READY | Origins are loopback ports, not separate hosts |
| The peer never receives the key and cannot change the router | §6 bullet 5, §4 | runtime `selectPeerRouter`; our leak checks | `interop.test.mjs` "peer metadata cannot redirect inference…"; browser `leak_checks` (model calls come only from the lender frame) | Hostile manifest `llm_router`, `mock` and `publisher_funded` ignored; no key reached a peer | Shown with a placeholder key, not a real one |
| Private context absent at the peer unless named | §6 bullet 6, §5 | partner request text (task id, loan ref, kind); bridge inputs `{task_id}` only | Browser: consent card and peer request bodies checked for amounts and tokens; `interop.test.mjs` bridge schema test | No amounts, loan ids or lender tokens at the peers | Natural-language request text depends on the model; a real model could include more (consent card shows it first) |
| Consent before every third-party contact; origin and purpose shown | §3.2(1), §5 | runtime `.ns-consent` | Demo B (Allow) and `demo_b_declined` (Decline) | Decline → zero peer requests, zero submissions | "Always allow" is the runtime's; not exercised |
| Exact network match or fail | §3.2(2) | runtime `RemoteRegistry` | `interop.test.mjs` renamed/missing network; reference interop (their link to our port) | Fails closed, on our fixtures and on Cognizant's own link | — |
| Stop: invalid network, cycle, over budget, denied origin | §6 bullet 7, §5 | runtime `RemoteRegistry`, `consumeRemoteBudget`, `manifestAllowsPeer` | `interop.test.mjs` (garbled, invalid, cycle, depth 5, 4 calls / 1 per peer / deadline, look-alike origins refused with zero fetches); `spec_profile.test.mjs`; reference interop level 3 | 11/11 and 12/12 pass. The cycle skip and per-peer budget were also seen in Chrome with Cognizant's networks | The runtime alone misses some invalid networks; see "Spec profile tests" |
| Writes: show destination and arguments; unknown outcome not retried | §3.1 | lender: `site.js` proposal dialog; peers: `bridge/write-window.js` | Demo A dialog (61500, "Matches the arbiter's…"); Demo B partner window; Demo C dialog | All confirmed by the user before the write | — |
| Peer definitions are untrusted input | §5 | backend firewall `src/mortgage/policy/firewall.py`; runtime | Demo C plus pytest payment tests | Prohibited action DENIED, run BLOCKED, `adapter_calls` 0 | Shown with a scripted "compromised model", not a real model following an injection |

## Optional

| Item | Source | Status |
|---|---|---|
| Coded-tool bundles and integrity digests | §3.2, §5 | Not used. All three networks are data-only |
| Publisher-funded default inference | §4 | Not offered. Every model call is BYOK |
| CRUSE presentation widgets | runtime | The runtime adds `render_cruse`; our flows don't depend on it |
| Partner bridge read in a hidden frame | runtime, nsdeploy-actions-v1 | `get_binder_requirements` / `get_fee_revision_requirements`; verified by the `bridge_callers` probe |
| §7 extensions (registries, payments, signed manifests) | §7 | Not implemented |

## Spec profile tests

`tests/js/spec_profile.test.mjs` maps each runtime-level clause of Profile 0.3 to a test against the runtime this project ships, using loopback fixtures and no model. Result: 12/12 pass.

| Clause | Test | Runtime alone | With our guard |
|---|---|---|---|
| §3.1 reject a missing agent reference before any model call | fixture network referencing `nobody` | Rejected | Rejected |
| §3.1 reject a duplicate agent definition or reference | `helper` defined twice | **Accepted (gap)** | Rejected: "agent 'helper' is defined more than once" |
| §3.1 reject an invalid front agent | manifest `front_man` not the network's front agent | **Accepted (gap)** | Rejected |
| §3.1 reject unsupported executable definitions before any model call | an agent with `class` but no declared coded-tool bundle | **Accepted (gap)**: it fails only when the model calls it | Rejected at load |
| §3.1 validate action arguments; show destination and arguments before a write | `ActionRegistry` prepare and execute | Pass: wrong type, missing and extra arguments refused; a declined review runs nothing | — |
| §3.1 timed-out write is an unknown outcome and is not repeated | a hanging action, 100 ms timeout | Pass: `unknown`, "outcome unknown", later actions `not_started`, one call | — |
| §3.1 repeated invocation is not by itself a cycle | `RemoteRegistry.checkCycle` | Pass | — |
| §3.2 reference → manifest at the site base; exact name or fail | fixture site | Pass | — |
| §5 a redirect to a different origin is a new destination | a peer manifest that 302-redirects to an origin the caller never allowed | **Gap**: the runtime follows it, contacts the other origin and adopts its manifest, with no policy check or consent | Refused before the other origin is contacted: partner files are fetched without following redirects |
| §3.4, §3.2 public artifact requests carry no credentials; the key never reaches the peer | request log at the fixture | Pass: no Authorization, no Cookie, no key | — |
| §4 key only to the router as Authorization; never in URL, body or trace; a missing key stops before any request | `LlmClient` with a stub fetch | Pass | — |
| §4 the user can delete stored profiles | `deleteByokProfile` | Pass | — |
| §5 private context only by explicit name | `filterSlyData`, `redactSlyData` | Pass | — |
| §3.3, §6 minimum public files | our three sites' manifests, networks and `links.json` | Pass | — |

The guard is `frontend/workspace/js/agent/spec-guard.js`. The lender page installs it before the runtime boots (`site.js`). It wraps the runtime's compile step, which every top and partner network goes through, and `fetch` for cross-origin GETs other than the model router. A test checks that it accepts every network that runs here: our three, and Cognizant's guesthouse, Harbor Tours and Pizza networks. The browser verifier asserts that it is installed on the live page (`credential_isolation.spec_guard`). The runtime itself is unchanged. The tests pin each gap ("the runtime alone now rejects …") so that an upstream fix shows up as a test to update.

Not tested here, and why:
- **Coded-tool sandboxing and SRI (§5).** None of the sites declares a bundle, and the guard refuses executable agents without one.
- **MCP consent (§3.1).** Our lender exposes MCP but calls no third-party MCP service.
- **"Always allow" consent relaxation (§3.2).** It is the runtime's, not exercised.

## Deviations from the skill's site template

- **Key-cookie guard on every page that loads the runtime.** On loopback hosts the runtime mirrors BYOK profiles, keys included, into the host cookie `nsweb_byok_profiles_v1`. Cookies ignore ports, so every app on that host can read the key. The lender workspace, the public `/agent/` page (both `workspace/js/agent/key-cookie.js`) and both peers (`peers/*/js/key-cookie.js`) block that cookie before the runtime loads: the page can neither write nor read it. Cognizant's sites don't have the guard; level 2 above shows their page writing the cookie and our Harborline page not seeing it.
- **Spec guard on the lender** (above).
- **The workspace's own AI model panel** in the Agents tab, which hides the runtime's settings panel there. It adds a free connection test, a separate opt-in paid tool-call test, tab-only storage by default, and in-flight cancellation.

## Accepted build warning

`build_network.mjs` warns that the lender's `partner_rules` differs from `templates/network.hocon`. The template's text is written for booking flows, and it would weaken our rule that partner requests carry no amounts, loan ids or tokens. We keep the domain version, and the warning is accepted. The peers produce no warnings.
