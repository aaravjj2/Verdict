# Verdict persistent closing workspace

A new synthetic workspace starts with an empty loan collection. Startup loads the deterministic rule packs. The scenario runner stays behind demo mode.

For invite-only browser onboarding and frontend integration, see [Customer onboarding](CUSTOMER-ONBOARDING.md).

## Start locally

From the Verdict checkout in PowerShell, run:

```powershell
$env:APP_ENV = 'local'
$env:DEMO_MODE = 'false'
$env:STATIC_DEMO_TOKENS = 'false'
$env:EMBED_WORKER = 'true'
$workspace = Join-Path $PWD 'var/persistent-closing'
New-Item -ItemType Directory -Force $workspace | Out-Null
$env:DATABASE_URL = 'sqlite:///' + (Join-Path $workspace 'workspace.db').Replace('\', '/')
$env:ARTIFACT_DIR = Join-Path $workspace 'artifacts'

$org = uv run --locked python -m mortgage.organizations init 'Synthetic Closing Office' | ConvertFrom-Json
$closer = uv run --locked python -m mortgage.organizations enroll $org.tenant_id closer-person 'Synthetic Closer' closer | ConvertFrom-Json
$approver = uv run --locked python -m mortgage.organizations enroll $org.tenant_id approver-person 'Synthetic Approver' approver | ConvertFrom-Json
$peer = uv run --locked python -m mortgage.organizations enroll $org.tenant_id insurance-person 'Synthetic Insurer' insurance_peer | ConvertFrom-Json
$closerHeaders = @{ Authorization = "Bearer $($closer.token)" }
uv run --locked uvicorn mortgage.api.app:app --host 127.0.0.1 --port 8080
```

Initialize and enroll once per workspace. The database operator verifies that the closer and approver are different people and distributes each credential to its owner. The CLI prints credentials once. The database stores their digests. Use `rotate <tenant_id> <principal_id>` or `revoke <tenant_id> <principal_id>` with the same CLI. A rotated, revoked, or expired credential invalidates its delegated runs. Changes to membership, role, and loan scope also affect delegated authority. Workspace runs created before migration 0011 require fresh authorization. Historical records remain available to eligible operators.

For a separate worker, set `EMBED_WORKER=false` and run `uv run --locked python -m mortgage.worker.main` with the same workspace configuration. Supply a stable `VIEW_URL_SECRET` if signed artifact URLs must survive an API restart.

## Close a new synthetic case

| Actor | Request | Contract |
| --- | --- | --- |
| Operator | `GET /v1/me` | Returns the current enrolled identity, organization, role, scope, and actions. The operator CLI handles enrollment and credential lifecycle. |
| Closer | `POST /v1/loans` | Supply an `external_ref` beginning with `SYN-`, fixed-rate USD monthly purchase terms, and an optional structured `loan_estimate`. Send `Idempotency-Key`. |
| Closer | `GET /v1/loans?q=…&readiness=…` | Search matches literal text in a reference or ID. Follow `next_cursor` with the same search and readiness filters. |
| Closer | `PATCH /v1/loans/{id}` | Send `expected_version`, changed terms or the Loan Estimate, and `Idempotency-Key`. Draft editing ends on receipt of a Closing Disclosure. |
| Closer | `POST /v1/loans/{id}/artifacts` | Send a supported synthetic JSON or PDF Closing Disclosure as base64 with `kind=closing_disclosure`. Record the Loan Estimate first. Read the artifact evidence resource to follow processing. |
| Closer | `POST /v1/loans/{id}/evaluations` | Send the current `expected_version`. Returned findings, amounts, APR, and receipt identify the deterministic evaluation. |
| Closer or approved agent | `POST /v1/loans/{id}/tasks` or the equivalent agent capability | Request evidence from an eligible assignee. Supply a stable idempotency key for retries. |
| Assigned counterparty | `POST /v1/tasks/{id}/submissions` | Submit the requested fields using the assignee bearer and idempotency key. |
| Closer or approved agent | `POST /v1/loans/{id}/proposals` or the equivalent agent capability | Draft a correction against the preview's version and evaluation ID. Use an idempotency key. When a counterparty has revised a fee, the preview suggests that fee alone; ask again after it is approved and evaluated to get the credit and terms. |
| Independent approver | `POST /v1/proposals/{id}/decisions` | Review the stored proposal. Send the intent hash, current version, decision, and idempotency key. |
| Closer and approver | Propose and approve `READY_FOR_EXTERNAL_REVIEW` | Read the new loan state and its receipt. `release_allowed` remains false. |
| Approver or auditor | `GET /v1/loans/{id}/audit` and `GET /v1/loans/{id}/audit/verify` | Retrieve receipts and verify the chain. |

The live HTTP schema is `/openapi.json`. Repository exports are `docs/openapi-workspace.json` and `docs/openapi.json` for workspace and demo modes. HTTP errors include `code`, `message`, `details`, and `correlation_id`. Portfolio, dashboard, and lender queue indicate an incomplete 500-loan window with `has_more_loans`. Use the loan-list cursor to read the full authorized collection.

Typical loan progression runs from `COLLECTING` through `HELD` and `REVIEW_READY` to `READY_FOR_EXTERNAL_REVIEW`. An updated version can reopen reconciliation. Artifacts begin `QUARANTINED` and finish `APPLIED`, `REJECTED`, or `EVIDENCE_ONLY`. Proposals begin `PENDING_REVIEW` and transition to a decision, expiry, or stale status. An independent authorized approver is required to apply a correction.

The loan detail `workflow` object is authoritative: it reports the stage, the next operation, the role responsible for it, whether the caller may take it now, the current blockers and missing inputs, and the version and evaluation identifiers that operation requires. It only ever names an operation the API exposes. A disclosure still in intake reports `disclosure_state` `QUARANTINED` with no actionable step; a rejected one reports the `UPLOAD_ARTIFACT` recovery step. Re-sending the bytes of a disclosure whose intake job exhausted its retry budget re-queues that job and records `artifact.requeued`, so a held loan is never unrecoverable; a duplicate of a healthy artifact still deduplicates without changing state.

`GET /v1/approvals` reports `decide_blocker` and its message using the same predicate the decision endpoint enforces, so a client is never offered a decision the server will refuse. The approval and assigned-task read models apply the caller's loan scope, role and organization in the query itself, before any window or cap.

## Connect a model client

An authorized closer can create a loan-scoped run with `inference.mode=external_model`, explicit consent, and these five capabilities: `get_loan_summary`, `list_open_findings`, `get_evidence_field`, `preview_financial_correction`, and `create_correction_proposal`. With the issued run bearer, read `GET /v1/agent-runs/{run_id}/model-contract` for the permitted tool schemas, deadline, remaining steps, invocation URL, and stop conditions.

The client can call the existing HTTP invocation route or discover and invoke the tools over MCP. Over MCP, the tool list names the one loan the run is for and states that amounts are whole cents. When a run ends, the reply that ended it and every later refusal say so and why; a new run is then needed. The client supplies its own approved inference provider. Financial amounts come from deterministic receipts. Model-run writes stop once a correction proposal commits, leaving the decision to a separate eligible person. Offline automation remains available through its deterministic route.

Keep one idempotency key per write. If a task or proposal commits before its invocation receipt persists, repeating the same request can return a verified `DOMAIN_COMMIT` receipt without repeating the operation. A recorded timeout keeps its original receipt and can include later confirmation. Outcomes without confirmation remain unknown. Check the run and loan records before authorizing another write.

## Verified boundaries

This workspace supports local, loopback-only synthetic closing. Intake accepts structured Loan Estimates and the existing restricted JSON and PDF disclosure formats. CSV, OCR, arbitrary lender PDFs, federation, funding, payments, and legally operative delivery remain outside this scope. The existing production configuration requires demo mode.

Run the locked backend suite with `uv run --locked pytest -o addopts= -q`. Persistent lifecycle and authority tests live in `tests/integration/test_persistent_closing.py`.
