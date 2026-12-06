# Known limitations

Written to be read before anyone relies on this tree. Each line distinguishes *verified here* from
*implemented but not exercised* from *not built*.

## Product scope

* **Synthetic, sandbox-only.** `release_allowed` is false in every path. No Closing Disclosure is
  delivered to a borrower, no funds move, no external system is called. The finance engine is real
  arithmetic; the surrounding policy is a fixture.
* **Not legal approval.** The rule pack is the regular equal-period APR subset: TRID zero / 10% / cure,
  fee classifications and the DTI threshold are fixture values (`demo-fixed-v1`). A legally reviewed
  pack is required before any real use.
* **No OCR or PDF text extraction.** Uploaded documents are screened (malformed, executable, active
  content), stored and classified through the server's accepted sets; text is not parsed out of them.

## Verification baseline

* **What the test figures mean.** `uv run pytest` collects 390 tests: 389 pass and 1 is skipped
  (it would create a directory symlink, which needs a Windows privilege this account does not hold;
  the skip carries that reason). The run is green (exit 0) on Windows 11 with Python 3.13. The
  acceptance driver, the workspace journey and edge-case drivers, the OpenAPI comparison and the
  migration check also passed; their reports are in `evidence/release/`, `evidence/integration/` and
  `evidence/edge-cases/`. A further check installed the release archive from scratch with
  `uv sync --locked` and started it from a new data directory. Those gates are the whole of what was
  verified.

## Configuration

* **`APP_ENV=production` does not start the released product.** The validator requires
  `DEMO_MODE=true` in production, while the invite-only workspace needs `DEMO_MODE=false`. Verified
  configurations are `APP_ENV=local` and `APP_ENV=staging`, behind TLS. Resolving this is a product
  decision that was deliberately not taken here (see `PORTABILITY.md` §5).
* **PostgreSQL is not verified.** Dialect-specific migrations and the `psycopg` extra exist; no server
  was run in this release. Do not claim PostgreSQL compatibility.
* **The S3 artifact adapter is not verified.** Only the local artifact directory was exercised.

## Identity

* **No identity provider.** An administrator hands out single-use invitation codes (24 h). Enrolled users sign in with local passphrases. There is no MFA, automated reset, or email delivery. Sessions
  are server-side and revocable; there is no SSO, SCIM or directory sync.
* **No row-level security.** Tenant isolation is enforced in the service layer and tested, not by the
  database.

## Platform and scale

* **Single node.** SQLite with one API process and one worker process. There is no horizontal scaling
  on SQLite, no read replica, no shared cache.
* **Verified on Windows 11 + Chrome only**, over loopback, with disposable SQLite databases. Linux,
  macOS and Safari/Firefox were not exercised. The code contains no absolute paths or drive letters,
  but that is a design property, not a test result.
* **Backups are not verified.** `deploy/backup.sh` exists; it was not run against a real volume.
* **Load and timing** were measured only for the 200-read API path and the pure arbiter (recorded in
  `docs/CONSOLIDATION-REPORT.md`); there is no load test for the workspace with several concurrent users.

## Audit and evidence

* **Tamper-evident, not WORM.** The per-loan hash chain detects modification and truncation; it does
  not prevent it, and there are no signed external checkpoints or off-site anchors.
* **Verification is local.** `GET /v1/loans/{id}/audit/verify` and `tools/verify_audit.py` re-walk the
  chain in this database; nothing attests the chain to a third party.

## Interface

* **Static frontend.** The JavaScript modules need no build. Targeted Node tests cover API and
  workspace invariants. Browser acceptance uses installed Chrome; there is no visual diff suite or i18n.
* **Browser sizes.** The release driver covers desktop and the R18 driver checks 1440×900, 1280×800,
  768×1024 and 390×844. Other browsers remain unverified.
* **`/workspace/` is a testing fixture.** It is served by URL and linked from no product screen. It
  exists because two acceptance drivers assert against it; removing it means removing those tests.
* **Expected console noise.** A signed-out `401` on `/v1/me`, a `404` for `/favicon.ico`, the
  deliberately refused `403` (segregation of duties) and the revoked-counterparty `401`. They are
  recorded in `evidence/release/release-acceptance.json` and are not defects.

## Delivery

* **Nothing was deployed.** No push, no remote transfer, no platform account was touched. The Agentplace
  process/disk/proxy behaviour is unknown (`AGENTPLACE-HANDOFF.md`).
* **Not built:** OCR, email, payments, LOS or vendor integrations, MCP/A2A surfaces, mobile apps,
  document delivery, e-signature, and multi-region anything.
