# Quickstart

After the install, everything below runs on the loopback interface with a disposable SQLite database. No
paid service and no external account is involved.

## 1 · Install

```bash
uv sync --locked          # Python 3.13 + the exact locked dependency set (dev group included)
```

`uv sync --locked` refuses to change `uv.lock`. If it fails on a machine without Python 3.13, install
3.13 first rather than editing the lockfile.

## Hosted coding environments

A hosted Codex/Agentplace workspace may be a sparse checkout that holds only part of this repository.
`uv sync --locked` reproduces the Python dependencies, but not omitted files or a browser runtime.
Check the paths a test needs before you read its result. For example, `tests/js/interop.test.mjs` reads
`peers/hazard_insurance/`, which is part of the repository. A checkout that omits it stops with `ENOENT`
before testing behavior. That is an incomplete checkout, not a pass and not an application defect; do not
create placeholder files. The sparse clone in the [README](README.md) leaves out `evidence/` and
`frontend/v3-performance/`; the full test suite needs a complete clone.

Run the full test and acceptance suites only from a complete checkout with the documented browser
runtime. In a hosted session, use the host-managed browser for interaction and screenshots rather than
installing a local one. After a VM restart, check again that Python 3.13, `uv`, the repository and its
venv are still present; a shell or cache path from an earlier session is not a durable dependency.

To reproduce a result, keep the checkout on the intended base revision, run `uv sync --locked`, then run
`uv run pytest`, `node --test tests/js/*.test.mjs`, `uv run python tools/export_openapi.py --check`
and `uv run --with playwright python tools/verify_release.py` where a browser is available (PORTABILITY.md §2). Record
missing-path or browser-runtime blockers separately from product test failures.

## 2 · Create the first organization

```bash
uv run python tools/provision_workspace.py "Synthetic closing office"
```

Expected output (identifiers differ per run):

```json
{
  "organization": {"tenant_id": "org-…", "name": "Synthetic closing office"},
  "administrator_invitation": "inv-…",
  "principal_id": "usr-…"
}
```

Copy the `administrator_invitation` code. Provisioning is the only operator step; everything else
happens through the product's screens. This command and the server must
open the same database. Without settings both use `var/mortgage.db`; with a `.env` (copy
[.env.example](.env.example)) both use the one it names. `--data DIR` changes the server's default database
to `DIR/verdict.db`. If you use that default, give the provisioning command `DATABASE_URL=sqlite:///DIR/verdict.db`.

## Shortcut · the synthetic demo

To look around without provisioning anything, skip steps 2–4:

```bash
uv run python tools/serve.py --demo          # data in var/demo; seeds itself after start-up
uv run python tools/serve.py --demo --reset  # discard var/demo and seed again
```

The sign-in page shows a "Synthetic demonstration" list while the office is prepared, which takes
a few seconds. Choose a person to enter. The persona passphrases are fixed synthetic values and
are shown only by a local demo server (`GET /v1/demo/workspace`, which returns 404 otherwise).
Invitation codes are never exposed. Use the normal steps below for anything that is not a demonstration.

## 3 · Start the release

```bash
uv run python tools/serve.py                    # http://127.0.0.1:8100/
uv run python tools/serve.py --port 8200        # or on another port
```

Expected output:

```
worker: pid 12345 (separate process, same database)
verdict: http://127.0.0.1:8100  (frontend /, api /v1, health /healthz, readiness /readyz)
database: sqlite:////…/var/mortgage.db
artifacts: /…/var/artifacts
```

`--no-worker` runs the API alone. A worker you start yourself does not read `.env`, so hand it over:
`uv run --env-file .env python -m mortgage.worker.main`. Without `DEMO_MODE=false` it looks only for work of the old
demo mode, and uploads never finish.
The launcher applies the migrations at startup, so there is no separate migrate command.

## 4 · Sign in

1. Open <http://127.0.0.1:8100/> — the landing page and its introduction film.
2. **Sign in to the workspace** → `/signin.html` → **Accept invitation** → paste the administrator code.
   An invitation is single use and expires within 24 hours.
3. You land in the workspace as `org_admin`. Invite a closer and an approver from **People**; each
   invitation appears once and is shown only to the administrator who created it.

## 5 · Walk the closing path

1. As the closer, **Loans → New closing file**. Enter `SYN-2026-0001`, principal `400000.00`, rate
   `7.000`, payment `2661.21`, term `360`, issued `2026-10-20`, disclosed APR `7.1163`, finance charge
   `562686.28`, amount financed `395349.32`. The five template fees can stay at zero.
2. Open the case → **Documents** → **Use the sample disclosure** → **Upload**. The server quarantines,
   ingests and evaluates it; the case moves to version 2 and the examination screen shows the findings
   (14 in this fixture), a `HELD` state, and `release_allowed: false`.
3. **Request evidence** for the counterparty, then open the generated credential in a separate context
   and submit from the scoped form. The receipt is recorded server-side.
4. As the closer, **prepare a correction**; the proposal is `PENDING_REVIEW`. Approving it from the same
   account is refused (`403`, segregation of duties).
5. Sign in as the approver, approve, and open the audit tab — the chain verifies.

The acceptance driver performs exactly this sequence and writes screenshots to `evidence/release/`.

## 6 · Check health

```bash
curl -s http://127.0.0.1:8100/healthz          # {"status": "alive"}
curl -s http://127.0.0.1:8100/readyz           # database and rule packs
uv run python -m mortgage.worker.main --check  # exit 0 only if a worker heartbeat is fresh
# with a .env: uv run --env-file .env python -m mortgage.worker.main --check
```

## 7 · Reset

Stop the server and delete the database and documents: `var/mortgage.db*`, `var/artifacts/` and `var/outbox/`, or
`var/data/` if you copied `.env.example`. The next start recreates the
database and applies the migrations; provision an organization again. Nothing outside those places
holds state.

## Troubleshooting

| Symptom | Cause |
| --- | --- |
| `Address already in use` | Another instance owns the port; pass `--port`. |
| Sign-in says the invitation is invalid | It was already accepted, or it expired (24 h). Invite again from **People**. |
| A browser write returns `403 BROWSER_ORIGIN_REQUIRED` | Check that `PUBLIC_ORIGIN` matches the address in the browser and the write includes `X-Verdict-Request: 1`. HTTP is allowed only on loopback. |
| `provisioning requires DEMO_MODE=false` | `DEMO_MODE=true` is in the environment or `.env`; the workspace products needs `false` (the launcher's default). |
| `/healthz/worker` reports a stale heartbeat | Check whether the worker is running and responding. If you used `--no-worker`, start it manually. |
| Uploads never finish | The worker is not running, so the queued job is never leased; check `/healthz/worker`. |
