# Agentplace hand-off

This tree is a complete, self-contained candidate: backend, product frontend, the production
introduction, the operational tooling and the acceptance evidence. It is not deployed on Agentplace. A public
demonstration runs on Vercel at <https://verdict-closing.vercel.app> (see [deploy/VERCEL.md](deploy/VERCEL.md)). No
part of the tree depends on the machine it was assembled on.

## What was verified, on what

| Gate | Command | Result |
| --- | --- | --- |
| Product acceptance, end to end in a browser | `uv run --with playwright python tools/verify_release.py` | 16/16 steps — `evidence/release/release-acceptance.json`, screenshots `01`–`16` |
| Test suite | `uv run pytest` | latest run in [README.md](README.md), "Verification in this release" |
| API surface | `uv run python tools/export_openapi.py --check` | exports match the application, both modes |
| Schema upgrade | `uv run python tools/migration_check.py --database <0014 copy> --report …` | 0015 + 0016 applied once, re-open no-op, rows preserved — `evidence/release/migrations.json` |
| Workspace journey driver | `uv run --with playwright python tools/verify_workspace_integration.py` | passed — `evidence/integration/` |
| Edge-case driver | `uv run --with playwright python tools/verify_edge_cases.py` | passed — `evidence/edge-cases/` |

Environment used: Windows 11, Python 3.13 (uv-managed), Chrome, loopback HTTP, disposable SQLite
databases. Update, 24 December 2026: the three browser drivers, the full test suite and the OpenAPI check also pass on
Linux with Chromium. macOS was not exercised. The table records the release run; migrations now run to 0023.

## What the acceptance run proves

The full closing path, driven through the product's own screens with real invitation codes and real
cookie sessions, against a fresh database:

1. The landing page plays the original production film; `/dossier/` serves the production dossier.
2. An administrator accepts an invitation and invites a closer and an approver.
3. The closer creates a case (version 1), uploads a Closing Disclosure, and the worker applies it
   (version 2, CD revision 1).
4. The examination screen shows the server's findings — 14 in this fixture, a `HELD` state, a
   `$3,475.00` TRID cure, a `$495.00` finance-charge understatement, APR `7.1163% → 7.1288%`, and
   `release_allowed: false`.
5. Evidence is requested; the counterparty submits through a scoped, expiring credential; the receipt is
   recorded server-side and shared with the lender.
6. A correction is proposed from the UI, the proposer's own approval is refused (`403`, segregation of
   duties), and an independent approver records the decision (version 4, `APPROVED`).
7. The audit chain verifies (11 events at that point).
8. Revocation deactivates the task-scoped counterparty, ends its session, preserves its submission, and
   the revoked credential is refused (`401`) with the browser returned to sign-in.
9. The API is stopped and started again on the same origin and database: the case resumes at the same
   version, the same state digest and the same audit head.

Console errors during the run are the four expected ones: a signed-out `401` on `/v1/me`, a `404` for
`/favicon.ico`, the deliberate `403` from the segregation-of-duties attempt, and the `401` from the
revoked counterparty.

## How to run it

```bash
uv sync --locked
uv run python tools/provision_workspace.py "Synthetic closing office"   # prints an invitation code
uv run python tools/serve.py --host 127.0.0.1 --port 8100
```

Full detail: [QUICKSTART.md](QUICKSTART.md). Configuration: [.env.example](.env.example) and
[PORTABILITY.md](PORTABILITY.md).

## What the platform must provide

1. **One long-lived Python 3.13 process** for the API plus static product, and **one worker process**
   (`python -m mortgage.worker.main`) — or the same binary with `EMBED_WORKER=true` on SQLite.
2. **A persistent volume** holding `var/data/` (SQLite database, artifacts). State, sessions and the
   audit chain must survive a restart; the acceptance run proves they do when the disk does.
3. **TLS in front**, and `PUBLIC_ORIGIN` set to exactly the address users type. One host name per
   instance: `localhost` and `127.0.0.1` are different origins.
4. **A single instance** while SQLite is the store. More than one server needs PostgreSQL; the full
   Python suite passes on PostgreSQL 16, and the hosted demonstration uses PostgreSQL.
5. **Outbound network only for optional features.** No email, payment or vendor call is made. The model
   relay (`/v1/model-relay`) forwards a signed-in user's requests to an allowlisted AI provider with that
   user's key, and `ARTIFACT_STORE=s3://…` calls the bucket. The server needs no provider API key.

## What is not known about Agentplace (please confirm before either option)

These were not verifiable from this tree and are the actual risks in the hand-off:

* Whether a long-lived process with a persistent volume is offered, and whether it may run for more
  than a few minutes.
* Whether two processes (API + worker) can share one volume, or whether only one process per app is
  allowed.
* Whether TLS termination and a custom host name are available, and what `Host` header arrives — the
  app checks `TRUSTED_HOSTS` and compares `Origin` to `PUBLIC_ORIGIN`.
* Whether the platform proxies or buffers streaming responses (SSE freshness), and whether it enforces
  its own request timeout below the 25 s SSE wait.
* Whether outbound requests are blocked by default (only the model relay and S3 storage need them; a proxy
  could also break the loopback assumptions in local mode).
* Whether secret values can be injected as environment variables without being written into the image.
* Whether a file larger than the sample disclosure (a few hundred kB) can be uploaded through the
  platform edge.

## What to change before any real use

* The shipped invite-only workspace needs `DEMO_MODE=false`; `APP_ENV=production` requires
  `DEMO_MODE=true` (the synthetic sandbox) or `SHOWCASE_MODE=true` (the guided showcase), so the invite-only
  workspace cannot start in production until that conflict is resolved (see `KNOWN-LIMITATIONS.md` and `PORTABILITY.md` §5).
  `STATIC_DEMO_TOKENS` must stay `false`.
* Replace the fixture rule pack only with a legally reviewed one, and re-run the acceptance driver.
* Add an identity provider: today people sign in with an invitation code and then a passphrase, and there is no
  MFA, no password reset and no email delivery — the administrator hands codes over out of band.
* Decide the audit retention story: the chain is tamper-evident, not WORM, and there are no external
  checkpoints.

## Files that matter

* `tools/serve.py` — the local launch path. The container files start `uvicorn` directly.
* `tools/verify_release.py` — the acceptance driver that produced the evidence.
* `evidence/release/` — report, screenshots, migration record.
* `docs/production/DEPLOYMENT-ARCHITECTURE.md` — the deployment image and its gates.
* `docs/BACKEND-MAP.md` — every route, transition and permission.
