# Hosted synthetic showcase (single origin)

Status, 6 December 2026: **deployment candidate, not deployed.** The local product is unchanged and still
passes acceptance. The hosted path below has been rehearsed on this workstation against loopback HTTP, SQLite
and a worker process, and is rehearsed by CI against PostgreSQL in Docker Compose. Public HTTPS, DNS and the
backup/restore drill are still owner-side gates. Nothing was purchased, and no public deployment is authorized
without the owner's approval.

## 1. What this adds

The guided demonstration (four synthetic cases, persona switching, CD intake, examination, scoped evidence,
assisted closing, correction preparation, independent approval, audit verification) becomes reachable by any
visitor, each in their own synthetic organization. The workspace UI, the introduction, the financial engine
and the invite-only workspace are untouched. Only two things change for a visitor:

- `GET /v1/demo/workspace` also answers in showcase mode, and creates the visitor's own organization.
- The one-click person buttons call `POST /v1/showcase/enter` instead of typing a published passphrase.

The local demonstration (`tools/serve.py --demo`, port 8100) keeps its published synthetic passphrases and its
single seeded workspace.

## 2. How a visitor is isolated

| Layer | Mechanism |
| --- | --- |
| Visitor identity | HttpOnly `verdict_visit` cookie: 32 random bytes, `visit_<43 base64url>`. Its SHA-256 is the `showcase_visit.token_hash`. No visitor id is accepted from the browser body or URL. |
| Tenant | First request creates `showcase_visit` → `organizations.initialize` → new `org-…` tenant. Every later request resolves the tenant only through that cookie. |
| Personas | `accounts.bootstrap_admin` enrolls the synthetic people. Their passphrases are **derived**, HMAC-SHA256(`VIEW_URL_SECRET`, `showcase:<visit_id>:<persona>`)[:40], and never stored in the manifest, the response or the database. |
| Session | `POST /v1/showcase/enter` mints the ordinary `verdict_workspace` session for that tenant through `services.accounts.login`, so cookie flags, revocation and role checks are the production ones. |
| Admission and quotas | `sessions.admit_session` (per-source, per-hour, active-session caps) and `services.quotas` run unchanged; each visit has one `demo_session` row like any sandbox session. |
| Seeding | The existing synthetic seeder runs over HTTP against this API (`demo_workspace.seed_workspace_http`), so the cases, disclosures, evidence request, binder, correction and approval are the real product objects, all inside the visitor's tenant. |
| Expiry | Visit TTL 8 h; expired or failed visits are replaced by a new organization on the next request. A visit stuck in `preparing` for 5 minutes (process restart) is replaced. The worker's `sweep_sessions` deactivates expired memberships and deletes their credentials. |
| Demo routes | `GET /v1/demo/workspace` and `POST /v1/showcase/enter` only ever read the caller's own visit row. There is no route that takes a tenant id, visit id or user id. |

`release_allowed` is a server-side property of the seeded loans and stays `false`; the showcase does not touch
the release gate, and no funding, delivery or payment capability is involved.

### Why not reuse `--demo` / `DEMO_MODE=true`

`DEMO_MODE=true` publishes fixed `demo:<principal>` bearer tokens and a single shared seeded workspace. Exposing
that publicly would let any visitor act as another's people and read shared records. The showcase keeps
`DEMO_MODE=false` and reuses only the tenant, session, quota, worker and seeder machinery. Startup enforces this:
`SHOWCASE_MODE=true` refuses `DEMO_MODE=true` or `STATIC_DEMO_TOKENS`, and requires an explicit
`VIEW_URL_SECRET` of at least 32 characters.

## 3. Single origin

The complete demonstration submits counterparty evidence through the same-origin counterparty forms already in
the workspace, so one origin is enough. `TITLE_ORIGIN` and `INSURANCE_ORIGIN` are optional in showcase mode and
have no default; if an operator sets them they are still validated as exact HTTPS origins, still granted CORS,
and still covered by the Content-Security-Policy rules. Nothing about origin validation, authorization or browser
security is relaxed. The separate-site integration deployment (`deploy/compose.prod.yml`, three origins) is
unchanged and remains the path for the real peer-agent topology; the showcase simply does not require it.

## 4. Hosting requirements

| Resource | Requirement |
| --- | --- |
| Host | 1 Linux VM, 2 vCPU / 2 GB RAM / 20 GB SSD, Docker Engine 24+ with Compose v2 |
| Network | 80 and 443 reachable (or 443 only, if a proxy you already run forwards to `127.0.0.1:8000`); PostgreSQL never published |
| Name | One DNS name with an A/AAAA record pointed at the host, if Caddy issues the certificate |
| Secrets | `POSTGRES_PASSWORD`, `VIEW_URL_SECRET` (32+ random characters), optional `METRICS_TOKEN` |
| Not needed | Mail, object storage, payments, a second or third domain, a model-router key |

Approximate cost at current list prices: one 2 GB VPS (about USD 12–24/month) and, if you want a distinct name,
one domain. Nothing has been purchased.

## 5. Deploy

```bash
git clone https://github.com/aaravjj2/Verdict.git /opt/verdict && cd /opt/verdict
git checkout <reviewed commit>
cp deploy/showcase.env.example deploy/showcase.env
# set SHOWCASE_HOST, ACME_EMAIL, PUBLIC_ORIGIN (https://<host>), TRUSTED_HOSTS, POSTGRES_PASSWORD, VIEW_URL_SECRET
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env --profile tls up -d --build
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env ps
```

The API container runs the migrations on start. Compose sets `DEMO_MODE=false`, `SHOWCASE_MODE=true` and
`STATIC_DEMO_TOKENS=false` itself; startup refuses any combination with a fixed demo token or a missing
`VIEW_URL_SECRET`. The seeder reaches the API at `http://127.0.0.1:8000` inside the API container, so the seeding
traffic never leaves the host. Add `--profile tls` only when Caddy should own
ports 80/443; without it the API answers on `127.0.0.1:8000` for your own proxy or for a rehearsal.

### Verify a deployment

```bash
curl -fsS https://$SHOWCASE_HOST/readyz
curl -fsS https://$SHOWCASE_HOST/healthz
curl -fsS https://$SHOWCASE_HOST/healthz/worker
uv run python tools/rehearse_showcase.py --base https://$SHOWCASE_HOST   # two visitors, isolation, entry
```

Then, in two separate browser profiles (not two tabs of one profile—cookies are per profile):

1. Open `/signin.html`. The synthetic panel appears after the cases are seeded (up to about 15 s).
2. Enter as the closer. Confirm `/app.html` shows four cases and `release_allowed` is not offered anywhere.
3. Switch to the approver from the guide. The role changes; the organization does not.
4. In the second profile, confirm a different organization (the display name is the same synthetic organization;
   compare `/v1/me` tenant ids) and that the first profile's case ids are not readable there.

## 6. Rollback

```bash
# code only, keep data
cd /opt/verdict && git checkout <previous reviewed commit>
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env --profile tls up -d --build
# take it offline quickly, keep everything
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env stop
# remove the whole demonstration, including synthetic data
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env down -v
```

Migrations are forward-only and additive (`0017_showcase_visit.sql` only creates a table and an index), so an
older image runs against a newer database without its showcase features; nothing else reads `showcase_visit`.

## 7. Backup and restore

```bash
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env exec -T postgres \
  pg_dump -U verdict verdict | gzip > verdict-$(date +%F).sql.gz
# restore into a scratch database, then point a copy of the API at it
gunzip -c verdict-2026-12-06.sql.gz | docker compose ... exec -T postgres psql -U verdict -d verdict_restore
```

The `appdata` volume holds quarantined artifacts; back it up with the database or accept that uploads are
synthetic and let the volume reset. The PostgreSQL volume is the only durable state that matters.

## 8. Security acceptance evidence

| Requirement | How it is proved | Result |
| --- | --- | --- |
| Two sessions cannot read each other | `tests/integration/test_hosted_showcase.py`: two real clients, `GET /v1/loans/{other}` → 403/404 | passed locally (SQLite, real uvicorn + worker) |
| Cannot switch into another visitor's tenant | `POST /v1/showcase/enter` has no tenant input; the forged/absent visit cookie gets 404 (same test, and `tools/rehearse_showcase.py`) | passed |
| Ordinary workspace data is not exposed | Test seeds an ordinary organization in the same database and asserts its loan is not listed or readable in a visit; `/v1/loans?q=SYN-2026-0001` returns nothing | passed |
| Replayed/expired/revoked credentials | Expired visit is replaced by a new tenant (test); session cookie is the ordinary one, so the existing session revocation tests apply; a visit token is single-use per creation | passed locally; revocation covered by existing suite |
| Quotas and cleanup | Every visit takes a `demo_session` row, so `sessions.admit_session` caps and `sweep_sessions` retire it; `services/quotas` is unchanged | covered by existing quota/sweeper tests, exercised by the test fixture |
| Segregation of duties | Seeded closer prepares, seeded approver decides; the assisted correction is created by the seeder through the same endpoints | passed in the rehearsal (`lands_on` approver, four seeded cases) |
| Container build, migrations, PostgreSQL, API+worker, proxy, restart | CI job `showcase` builds the Compose stack, waits for `/readyz`, runs the two-visitor rehearsal and prints worker liveness. Caddy/TLS is documented, not exercised in CI | CI |
| Public HTTPS, DNS, backup/restore drill | Owner side, after approval | not run |

## 9. Known limits

- The Docker daemon on this workstation was unavailable, so the container/Compose rehearsal runs in GitHub CI.
  No result is claimed here for a real public host.
- The 2 API workers in the image share one `VIEW_URL_SECRET`, which is required for persona derivation; keep it
  stable across restarts and replicas.
- A visit is 8 hours; nothing renews it. Reloading after expiry creates a new synthetic organization.
- Synthetic rows from expired visits are not deleted (only their credentials and memberships are retired); reset
  the database volume on a cadence if you want the disk back. No personal data is involved.
- `ARTIFACT_STORE=s3://…` exists but was not verified for this deployment; the default local `appdata` volume is
  the supported choice here.