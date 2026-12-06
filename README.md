# Verdict

A closing control plane for mortgage exceptions. A closing specialist records the Loan Estimate,
uploads the lender's Closing Disclosure, and the server computes every TRID tolerance and the cure
with exact decimal arithmetic. If evidence is needed the specialist requests it from one counterparty
through a scoped, expiring credential; the counterparty submits against a form that only accepts that
one request; a correction is proposed; and an approver who is not the proposer decides it. Every
consequential action writes a hash-chained audit receipt that an independent verifier can check.

Two properties are structural:

* **The server decides.** Finance, policy, versioning, segregation of duties and the audit chain live
  in `src/mortgage/`. The browser renders state and posts intent; it is never the authority.
* **Nothing is released.** `release_allowed` is false in every code path, no document is delivered to
  a borrower, no payment is made, and no external system is called. Synthetic data only.

![Landing introduction](evidence/release/01-landing-introduction.png)

## Requirements

* Python 3.13
* [uv](https://docs.astral.sh/uv/) (the lockfile is `uv.lock`; there is no `requirements.txt`)
* A Chromium-based browser for the interface (the acceptance driver drives Chrome)

## Hosted coding environments

`uv sync --locked` reproduces the Python dependencies, but not files omitted from a sparse checkout
or a browser runtime. Some hosted Codex/Agentplace workspaces materialize only part of this repository.
Before running the full suite, confirm that the paths it covers are present. For example, the JavaScript
interop tests require `peers/hazard_insurance/`; when that tree is omitted they fail with `ENOENT` before
testing behavior. Treat missing-file failures as an incomplete checkout, not as a passing test or an
application defect. The complete acceptance driver also requires its documented browser environment;
use the host's managed browser in hosted sessions rather than bootstrapping a local browser there.
See [QUICKSTART.md](QUICKSTART.md#hosted-coding-environments) for verification guidance.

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
| `/` | Landing page with the original production introduction film (`media/film/`) |
| `/dossier/` | The production dossier page |
| `/signin.html` | Sign in, or accept a single-use invitation |
| `/app.html` | The closing workspace (Overview, Loans, Tasks, Activity) |
| `/v1/…` | The API; `/docs` in local mode only |
| `/healthz`, `/readyz`, `/healthz/worker` | Liveness, readiness, worker heartbeat |
| `/workspace/` | Testing fixture from the backend's own acceptance harness — not linked from any product screen |

## Layout

| Path | Contents |
| --- | --- |
| `src/mortgage/arbiter/` | Pure finance engine: regular APR solver, TRID zero / 10% / cure, finance charge, DTI sensitivity. No I/O. |
| `src/mortgage/policy/` | Default-deny RBAC and loan scope, proposal firewall (allowlist, taint→sink), rule-pack loader. |
| `src/mortgage/services/` | Loans and versions, evaluations, proposals and decisions, tasks, artifacts, audit chain, events/outbox/jobs, accounts and organizations, idempotency. |
| `src/mortgage/api/` | FastAPI `/v1`, error envelope, correlation IDs, rate limit, SSE, sessions, static frontend. |
| `src/mortgage/worker/` | Leased durable jobs, outbox delivery, expiry and session sweeps, heartbeat, graceful shutdown. |
| `src/mortgage/config.py` | Deployment configuration validation and the browser security policy. |
| `db/migrations/` | 0001–0016, portable schema with dialect-specific immutability triggers. |
| `frontend/` | The product: landing, dossier, sign-in, workspace, `lib/`, `shared/ws/`, fonts, film. |
| `fixtures/` | Rule pack `demo-fixed-v1`, identities, scenario loans and artifacts, expected values. |
| `tools/` | Launcher, provisioning, OpenAPI export and the acceptance drivers. |
| `evidence/release/` | This release's acceptance report, screenshots and migration record. |
| `docs/` | Backend maps, onboarding, disclosure intake, production notes, OpenAPI documents. |

## Verification in this release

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

* [QUICKSTART.md](QUICKSTART.md) — provision, run, sign in, reset
* [ARCHITECTURE.md](ARCHITECTURE.md) — process model, data model, authority, audit chain
* [PORTABILITY.md](PORTABILITY.md) — configuration, origins, storage, deployment options
* [AGENTPLACE-HANDOFF.md](AGENTPLACE-HANDOFF.md) — what the receiving platform needs to know
* [KNOWN-LIMITATIONS.md](KNOWN-LIMITATIONS.md) — verified vs. unverified, in plain terms
* [ATTRIBUTION.md](ATTRIBUTION.md) — provenance of every part of this tree
* [docs/BACKEND-MAP.md](docs/BACKEND-MAP.md) — every route and state transition
* [docs/production/DEPLOYMENT-ARCHITECTURE.md](docs/production/DEPLOYMENT-ARCHITECTURE.md) — the deployment image

The rule pack is **not legal approval**: it is the regular equal-period APR subset with fixture
thresholds. See the limitations document before treating any number here as a compliance result.
