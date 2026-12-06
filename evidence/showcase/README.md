# Hosted showcase rehearsal evidence

Date: 6 December 2026. Commit under test: the same tree that carries this file (baseline `65b5134`).
Environment: this workstation, Windows, SQLite, one API process (`uvicorn`), one worker process,
loopback HTTP (`http://127.0.0.1:8200`), real Chrome via Playwright. The Docker daemon was unavailable
here, so the PostgreSQL/Compose rehearsal is the GitHub Actions `showcase` job, not this directory.

## Commands

```bash
uv run python tools/serve.py --showcase --port 8200
uv run python tools/rehearse_showcase.py --base http://127.0.0.1:8200
uv run pytest tests/integration/test_hosted_showcase.py -q
uv run pytest -o addopts="" -q       # full suite, 390 passed, 1 skipped
uv run --with playwright python tools/verify_release.py   # Release acceptance passed
node --test tests/js/*.mjs             # 39 passed
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env config   # valid
```

## Results

- `rehearsal.json` — two visitors, distinct tenants (`org-…`), four cases each, closer session,
  four owned loans, `HELD` / `release_allowed: false`, cross-tenant read `404`, no ordinary loan in a
  visit, approver switch inside the same tenant (`lands_on: #/approvals`), counterparty in the second
  visit, forged visit cookie `404`.
- `visitor-a-signin.png` — the unchanged sign-in page with the four synthetic people for the visitor's own
  organization.
- `visitor-a-demonstration.png` — the unchanged guided demonstration after entering as the closer, with the
  four seeded cases and `NEEDS CORRECTION` review.
- Second Chrome context: distinct `tenant_id`, role `closer`, its own case list; no 4xx asset or API responses
  (the only console error is the pre-existing `/favicon.ico` 404).

## Not proved here

Public HTTPS, a real DNS name, Caddy on 80/443, PostgreSQL on the host, backup/restore, and concurrent load
beyond two visitors. Those are the CI job (PostgreSQL + Compose + two-visitor rehearsal) and the owner-side
gates in `docs/production/HOSTED-SHOWCASE.md`.