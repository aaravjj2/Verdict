# Hosted synthetic showcase

Update, 24 December 2026: an early version of this stack ran on a public address with a Let's Encrypt certificate on
16 and 17 December. The server's address changed and that link no longer works. The current version has been run in
containers behind Caddy with a locally made certificate, not on a public address. Backup, restore, upgrade
and code rollback were rehearsed in containers on the same machine, without Caddy (section 7). Use a fixed address next time: a name
that contains the IP address stops working when the address changes.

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
| Tenant | First request claims a workspace prepared in advance (below), or creates `showcase_visit` → `organizations.initialize` → new `org-…` tenant. Every later request resolves the tenant only through that cookie. |
| Personas | `accounts.bootstrap_admin` enrolls the synthetic people. Their passphrases are **derived**, HMAC-SHA256(`VIEW_URL_SECRET`, `showcase:<visit_id>:<persona>`)[:40], and never stored in the manifest, the response or the database. |
| Session | `POST /v1/showcase/enter` mints the ordinary `verdict_workspace` session for that tenant through `services.accounts.login`, so cookie flags, revocation and role checks are the production ones. |
| Admission and quotas | `sessions.admit_session` (per-source, per-hour, active-session caps) and `services.quotas` run unchanged; each visit has one `demo_session` row like any sandbox session. |
| Seeding | The existing synthetic seeder runs over HTTP against this API (`demo_workspace.seed_workspace_http`), so the cases, disclosures, evidence request, binder, correction and approval are the real product objects, all inside the visitor's tenant. |
| Expiry | Visit TTL 8 h; expired or failed visits are replaced by a new organization on the next request. A visit stuck in `preparing` for 5 minutes (process restart) is replaced. The worker's `sweep_sessions` deactivates expired memberships and deletes their credentials. |
| Public agent page | `/agent/` has no visit, so it reads one more organization that the server seeds at start and replaces every six hours, keeping the old set until the new one is ready (`showcase.keep_public_cases`; a few seconds, and several API processes share it). Its cookie token is thrown away: `/v1/public` can read it and nobody can enter or change it. Its waiting correction is renewed each hour. |
| Ready in advance | Three seeded workspaces wait for the next visitors (`showcase.keep_spares`, `DECISIONS.md` D25), so most visitors can enter at once. A spare is a visit without a `demo_session` row; claiming it inserts the row, and the row's key lets only one visitor win. Admission limits come first. A spare nobody took is retired after 6 hours. |
| Agent files | `/agent/` offers partner sites only when `TITLE_ORIGIN` and `INSURANCE_ORIGIN` are both set. Otherwise the manifest, the network and the page name none (`hosted_agent.py`). |
| Many visitors at once | The seeder signs people in from the server's own address. Its requests carry a pass derived from `VIEW_URL_SECRET` (`showcase.seeder_pass`), so the login limit of 30 a minute counts each visit alone instead of all of them together; without a valid pass the limit is per client address as before. A failed visit is shown for 30 seconds before a reload replaces it. |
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

**The two partner sites are optional but worth having:** without them no visitor sees one site ask another.
`--profile partners` serves both from the same host as static files, in a container that gets only the three public
addresses: no secrets, no database. They need two more DNS names beside the showcase's own, such as
`demo.example.com`, `insurer.example.com` and `title.example.com` (a name under `demo.example.com` is refused).
Checked on one machine on 2026-12-24 with Caddy, HTTPS from its own local authority and PostgreSQL: both directions work.

## 4. Hosting requirements

| Resource | Requirement |
| --- | --- |
| Host | 1 Linux VM, 2 vCPU / 2 GB RAM / 20 GB SSD, Docker Engine 24+ with Compose v2 |
| Network | 80 and 443 reachable (or 443 only, if a proxy you already run forwards to `127.0.0.1:8000`); PostgreSQL never published |
| Name | One DNS name with an A/AAAA record pointed at the host, if Caddy issues the certificate |
| Secrets | `POSTGRES_PASSWORD`, `VIEW_URL_SECRET` (32+ random characters), optional `METRICS_TOKEN` |
| Recommended | Two more DNS names at the same host for the partner sites (section 3) |
| Not needed | Mail, object storage, payments, another domain, a model-router key |

Approximate cost at current list prices: one 2 GB VPS (about USD 12–24/month) and, if you want a distinct name,
one domain. Nothing has been purchased.

## 5. Deploy

```bash
git clone https://github.com/aaravjj2/Verdict.git /opt/verdict && cd /opt/verdict
git checkout <reviewed commit>
cp deploy/showcase.env.example deploy/showcase.env
# set SHOWCASE_HOST, ACME_EMAIL, PUBLIC_ORIGIN (https://<host>), TRUSTED_HOSTS, POSTGRES_PASSWORD, VIEW_URL_SECRET,
# and INSURANCE_ORIGIN and TITLE_ORIGIN for the partner sites (without them, leave out "--profile partners")
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env --profile tls --profile partners up -d --build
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

Back up:

```bash
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env exec -T postgres \
  pg_dump --no-owner -U verdict verdict | gzip > verdict-$(date +%F).sql.gz
```

Prove the backup by restoring it into a new database beside the live one. It stops at the first error:

```bash
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env exec -T postgres createdb -U verdict verdict_restore
gunzip -c verdict-$(date +%F).sql.gz | docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env \
  exec -T postgres psql -q -1 -v ON_ERROR_STOP=1 -U verdict -d verdict_restore
```

To go back to it, swap the two. The replaced data stays as `verdict_replaced` until you drop it:

```bash
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env stop api worker
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env exec -T postgres psql -v ON_ERROR_STOP=1 -U verdict -d postgres \
  -c 'ALTER DATABASE verdict RENAME TO verdict_replaced' -c 'ALTER DATABASE verdict_restore RENAME TO verdict'
docker compose -f deploy/compose.showcase.yml --env-file deploy/showcase.env start api worker
```

Never load a dump into the live database: its tables already exist, so nothing is replaced, and `psql` still reports
success.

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
| Backup, restore, upgrade and code rollback | Section 7 as written, on a local container copy, 24 December 2026 | passed |
| Public HTTPS, DNS | Owner side, after approval | not run for this version |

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