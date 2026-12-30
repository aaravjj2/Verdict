# Verdict

Days before a home closing, the final bill can cost more than the estimate the buyer was given. US federal rules limit
how much many of those fees may rise. Verdict reads both forms, shows which limits were broken and what the lender
should refund, and drafts the letter. On the lender's side it holds the file until a second person approves the
correction. Code does the arithmetic, agents explain and people decide.

**Have a minute?** [Check a bill](https://verdict-closing-1096516352309.us-east4.run.app/check/?sample=1) runs the
sample at once: no account, key or AI model.

**Try it:** <https://verdict-closing-1096516352309.us-east4.run.app> (Google Cloud Run); the
agent site is <https://verdict-closing-1096516352309.us-east4.run.app/agent/>. The two simulated
partner sites run at their own addresses: <https://verdict-insurer-1096516352309.us-east4.run.app> and
<https://verdict-title-1096516352309.us-east4.run.app>.

On the hosted site the public agent reads one shared set of sample cases. An approval you make there shows in your own
workspace only, not on the public agent page. To see the public agent change, run a local copy (below).

![The 3D introduction: a $495 processing fee on the closing disclosure that was not on the loan estimate](docs/images/introduction.jpg)

## For judges

| The public agent's tools answer with live figures | A second person decides; no agent can |
| --- | --- |
| ![Guided check on the public agent page: $615.00 still owed to the buyer and one correction waiting for a person](docs/images/public-agent.jpg) | ![The approver's screen with one correction waiting for an independent decision](docs/images/approval.jpg) |

Verdict's public agent explains a case and can ask partner companies' own agents what they need, but it cannot
change or approve anything.

![How Verdict's public agent, partner sites, people and server fit together](docs/architecture.svg)

Start it (Python 3.13 and [uv](https://docs.astral.sh/uv/); no account or key):

```bash
git clone --depth 1 --filter=blob:none --no-checkout https://github.com/aaravjj2/Verdict && cd Verdict
git sparse-checkout set --no-cone '/*' '!/evidence/' '!/frontend/v3-performance/'
git checkout
uv sync --locked
uv run python tools/serve.py --demo
```

The first three lines skip the test recordings and the first opening film: about 40 MB of files instead of about 200 MB. The demo does not use them, but the full test suite needs a complete clone.

Then, in about three minutes:

1. **The page and the check.** <http://127.0.0.1:8100/> opens with a 9-second film of the closing package. Then select
   **Try a sample**: the made-up forms are checked against the federal limits, $615.00 is owed, and a letter to the lender
   is drafted. <http://127.0.0.1:8100/intro3d/> is a 90-second 3D film; you can pause or skip it.
2. **The public agent, without a key.** At <http://127.0.0.1:8100/agent/>, choose `SYN-DEMO-0003` and select
   **Run guided check**. It calls the agent's six read-only tools in a fixed order, with no AI model. The
   case is `HELD` and the buyer is owed $615.00.
3. **Another company.** On the same page, select **Ask Harborline Insurance** and allow it. The page reads what the
   insurer's own site publishes for agents and asks what it can send, again with no AI model. The insurer and the title
   company are simulated; the demo starts their sites for you, each at its own address. Open the insurer's site from the
   answer and select **Ask Verdict what it needs**: now the insurer asks Verdict, and learns which cases wait for it. On the title
   company's site, **Check it with Verdict** sends a made-up fee sheet to Verdict's own bill check and shows the answer.
   Any other site can call the same check.
4. **The human decision.** At <http://127.0.0.1:8100/signin.html>, enter as **Robin Approver** with one click
   and approve the waiting correction.
5. **The proof.** Run the guided check on `SYN-DEMO-0003` again: the case is now `REVIEW_READY`, and the
   audit chain is longer and still valid. This happens on a local copy only. On the hosted site the public agent reads
   one shared set of sample cases, so your approval shows in your own workspace and not on this page.
   To finish the case, Casey Closer selects **Propose ready for review** and Robin Approver selects **Confirm readiness**.
6. **Your own comparison (optional).** Enter as Casey Closer, open **Verify Documents** and create a case. Each
   upload step has **Use a synthetic sample**, so you need no files: Verdict finds the new $495.00 fee and the
   two raised title fees, then shows that the revised document removes them.

To chat with the agent, select **Chat free, no key** on `/agent/`: free models through Kilo, which receives your messages
and the sample case data. Or enter your own AI provider key under **AI model settings**; it stays in your browser and goes
only to that provider. Then select one of the questions above the chat. The agent can then ask the same two companies' own agents.
On their sites, the question **Ask Verdict what it needs** needs no key; their chats need your own AI provider key.

The warning about unsupported amounts is also a small library on its own: [`packages/figure-check`](packages/figure-check/).

**What makes it an open agentic web site**

* The agent, its tools and its network are published as plain files that other agents can read, and
  the runtime from Cognizant's agentify-website skill is used unchanged.
* **Check your own closing bill** (`/check/`): upload both forms as PDFs, or type or paste the fees from your Loan Estimate and Closing Disclosure and see
  which went up more than Regulation Z allows, what should be refunded, and a letter to the lender. The public agent and
  other sites' agents can ask for the same check (`check_closing_bill`). Nothing entered is stored. Not legal advice.
* Any agent site can ask Verdict: its action bridge shares the six synthetic case reads and `check_closing_bill` with every site, and no writes.
* The visitor agrees to every partner contact, and sees the question first. The page itself removes partner
  actions that write, whatever the model asks for.
* The public agent can only read. The fee, credit and finance-charge results it quotes are computed by the
  server's exact arithmetic, not by a model. After each answer the page looks up the amounts
  written in digits in the records the chat has read, and warns the visitor about any that is not there.

**Not done yet:** a real AI model has only been tried through a free service, and the 3D introduction has not been seen
in Firefox or on a real graphics card. More in [KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md).

## Two rules built into the code

* **The server decides.** Finance, policy, versioning, separation of duties and the audit chain live in
  `src/mortgage/`. The browser shows state and sends requests; it is never the authority.
* **Nothing is released.** `release_allowed` is false in every code path, no document is delivered to a borrower, no
  payment is made, and no outside system is told to act. Synthetic data only. The server calls an AI provider only when a
  signed-in user sends a model request through its relay (`/v1/model-relay`), with the user's own key.

## Requirements

* Python 3.13
* [uv](https://docs.astral.sh/uv/) (the lockfile is `uv.lock`; there is no `requirements.txt`)
* A current Chromium, Firefox or Safari-type browser for the interface (the acceptance driver drives Chrome)

## Try it in one command (synthetic demo)

```bash
uv sync --locked
uv run python tools/serve.py --demo               # http://127.0.0.1:8100/signin.html
uv run python tools/serve.py --demo --reset       # start the demonstration over
```

`--demo` uses its own data directory (`var/demo`) and, once the server is up, builds a synthetic
closing office through Verdict's own API: an administrator, a closer, an independent approver, an
insurer counterparty, and four cases at different points of the closing path: a held disclosure, an
outstanding binder request, a correction waiting for approval and an empty intake. The sign-in page
then lists those people. One click enters as any of them, and a **Guide** in the workspace says
who acts next on each case. No document or invitation code is needed. Every figure is the
deterministic engine's real output, and release stays blocked (`release_allowed` is always false).
The demo runs the invite-only workspace against its own database: startup refuses the demo manifest
when `APP_ENV` is not `local` or `DEMO_MODE` is true, and `--reset` only deletes a directory that the
demo itself created.

## Run it

```bash
uv sync --locked                                  # exact, locked dependency set
uv run python tools/provision_workspace.py "Synthetic closing office"
uv run python tools/serve.py                      # http://127.0.0.1:8100/
```

`provision_workspace.py` prints an `administrator_invitation` code. Open
<http://127.0.0.1:8100/signin.html>, choose **Accept invitation**, and use that code. Everything
after that — inviting staff, creating a case, uploading the disclosure, requesting evidence, approving
— happens in the product's own screens. `tools/serve.py` is the single documented entry point: it
applies the migrations, mounts `frontend/` on the API's own origin and starts the worker as a separate
process against the same database.

Details, expected output and troubleshooting: [QUICKSTART.md](QUICKSTART.md).

## Routes

| Path | Serves |
| --- | --- |
| `/` | Main page: opens with a 9-second film of the closing package (`media/film/`), then a live check of one sample case |
| `/intro3d/` | The 90-second 3D introduction |
| `/signin.html` | Sign in, or accept a single-use invitation |
| `/app.html` | The closing workspace (Overview, Loans, Tasks, Activity) |
| `/v1/…` | The API; `/docs` in local mode only |
| `/healthz` (or `/health`), `/readyz`, `/healthz/worker` | Liveness, readiness, worker heartbeat |
| `/workspace/` | Testing fixture from the backend's own acceptance harness — not linked from any product screen |
| `/agent/` | Public read-only closing desk (Cognizant Open Agentic Web Phase One): browser-executed agent runtime on free models or a visitor's own key, reading synthetic cases from `GET /v1/public/*`; see [docs/COGNIZANT-PHASE-ONE.md](docs/COGNIZANT-PHASE-ONE.md) |

## Layout

| Path | Contents |
| --- | --- |
| `src/mortgage/arbiter/` | Pure finance engine: regular APR solver, TRID zero / 10% / cure, finance charge, DTI sensitivity. No I/O. |
| `src/mortgage/policy/` | Default-deny RBAC and loan scope, proposal firewall (allowlist, taint→sink), rule-pack loader. |
| `src/mortgage/services/` | Loans and versions, evaluations, proposals and decisions, tasks, artifacts, audit chain, events/outbox/jobs, accounts and organizations, idempotency. |
| `src/mortgage/api/` | FastAPI `/v1`, error envelope, correlation IDs, rate limit, SSE, sessions, static frontend. |
| `src/mortgage/worker/` | Leased durable jobs, outbox delivery, expiry and session sweeps, heartbeat, graceful shutdown. |
| `src/mortgage/config.py` | Deployment configuration validation and the browser security policy. |
| `db/migrations/` | 0001–0024, portable schema with dialect-specific immutability triggers. |
| `frontend/` | The product: landing, dossier, sign-in, workspace, `lib/`, `shared/ws/`, fonts, film. |
| `frontend/agent/` | Public read-only synthetic agent site (`/agent/`): manifest, resolved network, read-only site actions, unchanged pinned Cognizant runtime copy. |
| `fixtures/` | Rule pack `demo-fixed-v1`, identities, scenario loans and artifacts, expected values. |
| `tools/` | Launcher, provisioning, OpenAPI export and the acceptance drivers. |
| `evidence/release/` | This release's acceptance report, screenshots and migration record. |
| `docs/` | Backend maps, onboarding, disclosure intake, production notes, OpenAPI documents. |

## Verification in this release

Latest full run, 2026-12-26 (Linux, SQLite and PostgreSQL 16): the full Python suite of 908 tests and all 250 JavaScript tests passed;
tests that need PostgreSQL are skipped on SQLite. On 2026-12-25, from a clean copy,
the setup steps in QUICKSTART and the three browser drivers below passed too. Cognizant's site checker passed on
`/agent/` and both partner sites, with its real-model request skipped because there was no key.
The table below is the earlier release run, kept with its recorded evidence.

| Gate | Result |
| --- | --- |
| Acceptance driver (`tools/verify_release.py`) | 16/16 steps, including restart recovery — `evidence/release/release-acceptance.json` |
| Test suite (`uv run pytest`) | 389 passed, 1 skipped (creating a directory symlink needs a Windows privilege this account does not hold) |
| OpenAPI (`tools/export_openapi.py --check`) | exports match the application in both modes |
| Migrations (`tools/migration_check.py`) | 0015 and 0016 apply once to a 0014 database, re-open is a no-op, rows preserved |
| Workspace journey driver (`tools/verify_workspace_integration.py`) | passed: disclosure applied, findings and cure, scoped counterparty, proposed and independently approved correction, audit verified, refused-upload recovery, four viewports, restart persistence — `evidence/integration/` |
| Edge-case driver (`tools/verify_edge_cases.py`) | passed: evidence-only artifact then refusal, stale proposal invalidated and refused, receipt in a fresh browser, revoked code replay, live delivery, disconnect and recovery — `evidence/edge-cases/` |
| Clean install (`uv sync --locked` in an extracted copy of the release archive) | unit tests green; the launcher answered `/healthz`, `/readyz`, `/healthz/worker`, `/`, `/signin.html` and `/dossier/` with `200` |

What was not verified, and what the platform hand-off still needs, is in
[KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md).

## Documentation

* [QUICKSTART.md](QUICKSTART.md) — provision, run, sign in, reset, hosted coding environments
* [ARCHITECTURE.md](ARCHITECTURE.md) — process model, data model, authority, audit chain
* [PORTABILITY.md](PORTABILITY.md) — configuration, origins, storage, deployment options
* [AGENTPLACE-HANDOFF.md](AGENTPLACE-HANDOFF.md) — what the receiving platform needs to know
* [KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md) — verified vs. unverified, in plain terms
* [docs/ENTRY.md](docs/ENTRY.md) — draft text for the competition entry
* [ATTRIBUTION.md](ATTRIBUTION.md) — provenance of every part of this tree
* [docs/BACKEND-MAP.md](docs/BACKEND-MAP.md) — every route and state transition
* [docs/production/DEPLOYMENT-ARCHITECTURE.md](docs/production/DEPLOYMENT-ARCHITECTURE.md) — the deployment image
* [docs/COGNIZANT-PHASE-ONE.md](docs/COGNIZANT-PHASE-ONE.md) — public read-only agent site, official checker results, evidence and handoff (dated record, 2026-12-19)

The rule pack is **not legal approval**: it is the regular equal-period APR subset with fixture
thresholds. See the limitations document before treating any number here as a compliance result.

## Licence

Verdict is under the [MIT licence](LICENSE). Bundled libraries, fonts and runtimes keep their own licences; see
[ATTRIBUTION.md](ATTRIBUTION.md).
