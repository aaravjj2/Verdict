# Deploying Verdict on Vultr (single host)

> Looking for the hosted synthetic showcase? Use `deploy/compose.showcase.yml` and
> `docs/production/HOSTED-SHOWCASE.md`. It is a single origin with a per-visitor synthetic organization; the
> three-origin stack below is the separate-site integration deployment and is not required for the showcase.

Prepared, not yet run against a live server. Nothing here is provisioned automatically; every paid resource
needs the owner's approval first.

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

Restore drill (monthly): download a dump, `gunzip | psql` into a scratch database, start the API against it, and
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
