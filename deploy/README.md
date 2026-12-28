# Deploying Verdict on a single VM

> Looking for the hosted synthetic showcase? Use `deploy/compose.showcase.yml` and
> `docs/production/HOSTED-SHOWCASE.md`. It needs one origin, or three with the partner sites, and gives each visitor a synthetic organization; the
> three-origin stack below is the separate-site integration deployment and is not required for the showcase.
> To run the showcase on Vercel, see `VERCEL.md`.

Prepared, not yet run against a live server. Nothing here is provisioned automatically; every paid resource
needs the owner's approval first.

## Cloud Run with an embedded worker

With `EMBED_WORKER=true`, run one Uvicorn process per instance. The worker polls PostgreSQL in a thread.
Request-only CPU can pause it after a response, leaving queued jobs and retries waiting for traffic and
`/healthz/worker` reporting stale after 30 seconds without a beat. Turn request-only CPU off so the worker
runs while an instance is up:

```bash
gcloud run services update "$SERVICE" --region "$REGION" --min=0 --max=1 --no-cpu-throttling
```

This uses instance-based billing. With no minimum instance the service still stops when idle, so work queued
just before it stops waits for the next request. `--min=1` avoids that and is billed around the clock.

## Host choice (Vultr, Google Cloud, any VM)

The stack is plain Docker Compose and has no provider dependency, so the host does not change anything below.
The only provider-specific parts are the VM shape, the firewall and object storage:

| | Vultr | Google Cloud |
|---|---|---|
| VM | Cloud Compute, 2 vCPU / 4 GB, Ubuntu LTS | Compute Engine `e2-medium` (2 vCPU / 4 GB), Ubuntu LTS |
| Firewall | Cloud Firewall group: 22 (your IP only), 80, 443 | VPC firewall rules with the same ports; do not assign an ephemeral external IP to the DB |
| Object storage | Object Storage (S3 API) | Cloud Storage is not S3, so either leave `ARTIFACT_STORE` unset (artifacts land in the `appdata` volume) or point `S3_ENDPOINT_URL` at an S3-compatible provider. GCS's XML/HMAC interoperability is untested here — do not assume it works without a rehearsal |

Because the API and worker share the `appdata` volume, leaving `ARTIFACT_STORE` unset is a supported single-host
configuration — it just means artifacts and backups live on that volume, so the volume becomes part of the backup
scope rather than the bucket.

### Backups when `ARTIFACT_STORE` is unset

`deploy/backup.sh` streams into `tools/upload_backup.py`, which needs an S3 target. On a host without one, dump
to local disk and copy it off the VM instead:

```bash
docker compose -f deploy/compose.prod.yml --env-file deploy/.env exec -T postgres \
  sh -c 'pg_dump --no-owner --format=plain -U "$POSTGRES_USER" "$POSTGRES_DB"' | gzip -9 > /var/backups/verdict-$(date +%F).sql.gz
```

Copy that file off the VM nightly (rsync, or the provider's snapshot feature). A snapshot alone is not a restore
drill — the drill below is what proves the backup.

## What runs

| Container | Role |
|---|---|
| `caddy` | TLS for the three origins, HTTP→HTTPS, counterparty static sites, `Access-Control-Allow-Origin: *` on agent files |
| `api` | FastAPI control plane (`uvicorn`, 2 workers) |
| `worker` | Durable jobs, outbox, sweeps (`python -m mortgage.worker.main`) |
| `postgres` | PostgreSQL 16, internal network only |
| `render` | One-shot: renders browser files for the real origins (`tools/render_deployment.py`) |

Artifacts go to Vultr Object Storage (S3 API) when `ARTIFACT_STORE=s3://…` is set.

## Vultr resources

1. Cloud Compute VM, 2 vCPU / 4 GB, Ubuntu LTS, in the same region as the Object Storage cluster.
   Firewall: allow 22 (your IP only), 80, 443.
2. Object Storage subscription with two buckets: `verdict-artifacts`, `verdict-backups`. Create an access key.
3. Three domains on separate registrable names (the agentic-web peers must be different sites), with A/AAAA records
   pointing at the VM: lender, title, insurer.

## First deploy

```bash
git clone https://github.com/aaravjj2/Verdict.git /opt/verdict && cd /opt/verdict
cp deploy/.env.example deploy/.env   # fill in hosts, secrets, bucket keys
docker compose -f deploy/compose.prod.yml --env-file deploy/.env up -d --build
docker compose -f deploy/compose.prod.yml --env-file deploy/.env ps
```

Checks after deploy:

```bash
curl -fsS https://$LENDER_HOST/readyz
curl -fsS https://$LENDER_HOST/healthz/worker
curl -sI https://$TITLE_HOST/agent-manifest.json | grep -i access-control-allow-origin
```

Then run the official agentic-web validators (`build_network.mjs --check`, `check_partner.mjs`) against the three
HTTPS origins, and the browser verifiers in `tools/` pointed at the lender origin.

## Backups

`deploy/backup.sh` dumps PostgreSQL and uploads it to `BACKUP_STORE`, keeping 14 days. Add to the host crontab:

```
15 3 * * * cd /opt/verdict && deploy/backup.sh >> /var/log/verdict-backup.log 2>&1
```

Restore drill (monthly): download a dump, load it into `verdict_restore` as under Rollback, start the API against it, and
call `/v1/loans/{loan_id}/audit/verify` for a few loans.

## Monitoring

Set `METRICS_TOKEN` and scrape `https://$LENDER_HOST/metrics` with `Authorization: Bearer <token>`. Queue gauges
(`verdict_jobs_*`, `verdict_outbox_*`, `verdict_worker_heartbeat_age_seconds`) come from the database, so they cover
the worker process too. Uptime-check `/healthz`, `/readyz` and `/healthz/worker`.

## Updates

```bash
cd /opt/verdict && git pull
docker compose -f deploy/compose.prod.yml --env-file deploy/.env up -d --build
```

Migrations run at API start-up (serialized with a PostgreSQL advisory lock).

## Rollback

Migrations are forward-only: there is no `down` migration, and an older image will not understand a newer schema.
So roll back by returning to the previous commit *and* restoring the database to the matching dump.

```bash
cd /opt/verdict
git log --oneline -5                      # find the commit that was running
git checkout <previous-commit>            # detached HEAD is fine for a rollback
docker compose -f deploy/compose.prod.yml --env-file deploy/.env up -d --build
```

If the rolled-back build predates the last migration, the schema must go back too:

```bash
docker compose -f deploy/compose.prod.yml --env-file deploy/.env stop api worker
docker compose -f deploy/compose.prod.yml --env-file deploy/.env exec -T postgres \
  sh -c 'createdb -U "$POSTGRES_USER" verdict_restore'
gunzip -c /var/backups/verdict-<date>.sql.gz | \
  docker compose -f deploy/compose.prod.yml --env-file deploy/.env exec -T postgres \
  sh -c 'psql -q -1 -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d verdict_restore' &&
docker compose -f deploy/compose.prod.yml --env-file deploy/.env exec -T postgres \
  sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -c "ALTER DATABASE \"$POSTGRES_DB\" RENAME TO verdict_replaced" -c "ALTER DATABASE verdict_restore RENAME TO \"$POSTGRES_DB\""'
docker compose -f deploy/compose.prod.yml --env-file deploy/.env start api worker
```

The dump goes into a new database, and the swap happens only if it loaded without an error. The replaced data stays as
`verdict_replaced` until you drop it. Never load a dump into the live database: its tables already exist, so nothing is
replaced, and `psql` still reports success.

Verify a rollback the same way as a deploy: `/readyz`, `/healthz/worker`, then
`GET /v1/loans/{loan_id}/audit/verify` on a loan created before the change. If the audit chain verifies from its
first event, the restored schema and the restored envelopes agree.

Restoring a dump discards every write since that dump. That is the correct trade only when the newer schema or
data is the problem; for an application-only regression, prefer a forward fix.

