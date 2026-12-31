# Mortgage backend implementation map

This map covers the checkout of GitHub main at f0ad2ff and the repairs on the local fix/backend-audit-map branch. It maps the supplied Mortgage Backend Architecture and Implementation Spec, RFC-001 v0.1, to observed code and evidence. The attachment supplies product requirements and acceptance criteria. Its historical assignment of workers and future operating instructions do not authorize new tooling, deployment, access to real data or changes outside this checkout.

The running product is a synthetic post-application closing control plane. It coordinates evidence, runs fixed deterministic checks, and records separate human decisions. The highest local readiness is READY_FOR_EXTERNAL_REVIEW. The application always returns release_allowed=false.

## Runtime and trust boundaries

~~~mermaid
flowchart LR
  UI["Same-origin frontend or HTTP client"] --> API["FastAPI — demo identity, role, loan scope"]
  API --> S["Domain services — loan lock, expected version, idempotency"]
  S --> Q["Quarantine + content-addressed filesystem"]
  Q --> J["Ingest job — schema and provenance checks"]
  J --> S
  S --> E["Pure Decimal arbiter + digest-checked rule pack"]
  E --> S
  S --> F["Proposal firewall"]
  F --> H["Separate human decision over pinned intent"]
  H --> SQL["Relational transaction — state, audit, event, outbox"]
  SQL --> W["Durable worker — job lease and delivery claim"]
  W --> L["Local event log or readback of an uncertain adapter outcome"]
~~~

| Layer | Implementation | Ownership and boundary |
| --- | --- | --- |
| HTTP, lifecycle and UI | [api/app.py](../src/mortgage/api/app.py), [serve_demo.py](../tools/serve_demo.py), [shared/live.js](../frontend/shared/live.js) | Routes accept scoped demo identities. The browser uses server actions and renders unknown current amounts without substituting prior figures. Live polling reads server state. The SSE API is separately available. |
| Request and response shape | [contracts.py](../src/mortgage/contracts.py), [errors.py](../src/mortgage/errors.py), [OpenAPI](openapi.json) | Strict request types where declared, canonical response envelope, integer minor units, decimal strings for rates. Response dictionaries and SSE payloads are not a complete generated client SDK. |
| Storage | [db.py](../src/mortgage/db.py), [migrations](../db/migrations), [seed.py](../src/mortgage/seed.py) | SQLite and PostgreSQL 16.16 verified locally. Composite tenant keys for core relations. Write-once versions, artifacts, evaluations, decisions and audit rows. Demo seeding is enabled through demo mode. |
| Evidence | [artifacts.py](../src/mortgage/services/artifacts.py), [tasks.py](../src/mortgage/services/tasks.py) | Bounded JSON/PDF screening, SHA-256 object key, associated fields with lineage and taint. Closing disclosures project recognized fields into a new snapshot. Title notices stay isolated. Counterparty submissions are scoped to recipient and expected version. |
| Finance | [arbiter/engine.py](../src/mortgage/arbiter/engine.py), [rules.py](../src/mortgage/arbiter/rules.py), [apr.py](../src/mortgage/arbiter/apr.py), [types.py](../src/mortgage/arbiter/types.py) | Pure arithmetic and typed findings, no database or network. Covers the fixed equal-monthly fixture, modeled fee buckets, finance charge, modeled insurance and DTI sensitivity. |
| Policy | [firewall.py](../src/mortgage/policy/firewall.py), [rule_pack.py](../src/mortgage/policy/rule_pack.py), [demo pack](../fixtures/policy/demo-fixed-v1.json) | Role allowlist, visibility scope, taint-aware operation checks, immutable policy digest and date/product selection. Unavailable rules hold the loan. |
| State and approval | [loans.py](../src/mortgage/services/loans.py), [evaluations.py](../src/mortgage/services/evaluations.py), [proposals.py](../src/mortgage/services/proposals.py), [idempotency.py](../src/mortgage/services/idempotency.py) | Domain services own version transitions and readiness. Approver supplies the server-issued hash and expected version. The actor comes from the authenticated request. |
| Audit and delivery | [canonical.py](../src/mortgage/canonical.py), [audit.py](../src/mortgage/services/audit.py), [events.py](../src/mortgage/services/events.py), [worker/main.py](../src/mortgage/worker/main.py), [adapters/base.py](../src/mortgage/adapters/base.py) | Domain-separated audit chains, per-loan events, local delivery, leased jobs and readback for unknown outcomes. Payment adapter refuses. The independent verifier lives outside the app. |
| Operations | [metrics.py](../src/mortgage/metrics.py), [logs.py](../src/mortgage/logs.py), [local Compose](../infra/local/docker-compose.yml) | Liveness, rule-pack readiness, process-local counters, correlated logs and a loopback local PostgreSQL definition. Production service monitoring, security review and recovery are separate. |

## Persistence and transitions

| Aggregate | Tables | How data moves |
| --- | --- | --- |
| Identity and scope | tenant, principal, membership | Demo token identifies a seeded principal. Membership binds tenant, role, organization and loan scope. A production identity provider is not configured. |
| Loan and evidence | loan, loan_version, artifact, artifact_processing, field_evidence | A quarantined latest closing disclosure holds the loan. A newer received disclosure takes precedence over older pending uploads. Valid ingestion creates a new immutable version. A rejected latest disclosure leaves the hold in place. Fields contain source identity, region/pointer, normalized value, taint and lineage. |
| Policy and findings | rule_pack, evaluation, finding | Rule pack digest and product/date determine applicability. Evaluation pins the snapshot. Findings resolve or become superseded as the active evaluation changes. Evidence requests are represented by task linkage and finding state. |
| Proposal and human decision | proposal, decision, commit_record, idempotency_record | Pending proposal pins version, snapshot, rule pack and evaluation. Changed evidence or evaluation makes it stale. Human rejection records a decision without changing amounts. Valid correction writes a new version. A separate approval can mark external review readiness. Replay checks bind actor, key and request payload. |
| Counterparty | task, task_submission | A simulated invitation binds assignee, role, expiry, allowed fields and expected version. An outdated reply requires reissue. A validated reply contributes evidence, never a direct change to lender-committed amounts. Pre-migration invitations without a recorded version must also be reissued. |
| Audit and events | audit_chain_head, audit_event, domain_event | Append increments chain and event sequence under the loan lock. Audit records hash canonical payloads and can be verified independently from an export. SSE uses the domain event cursor. |
| Work and delivery | job, outbox | Jobs lease work and retry deterministic operations under a budget. An outbox claim is committed before invoking an adapter. Safe pre-write failure can retry after backoff. An interrupted or expired claim becomes UNCERTAIN and can only resolve by readback. |

Migrations 0001 and 0002 create the existing relational and immutability invariants. Migration 0003 adds delivery claim fields, retry scheduling, task version binding, and indexes for delivery and latest-disclosure lookups. Database administrators can still rewrite data. Hash verification does not provide independent retention or externally signed checkpoints.

~~~mermaid
sequenceDiagram
  participant C as Closer
  participant A as API and policy
  participant D as Database
  participant H as Approver
  C->>A: Propose correction for expected loan version
  A->>D: Loan lock, active evaluation, then pinned intent
  A-->>C: Proposal ID, preview, intent hash
  H->>A: Approve or reject, expected version, intent hash, key
  A->>D: Recheck scope, freshness, policy and segregation
  alt Eligible approval
    A->>D: Persist decision, commit, version, audit and outbox atomically
  else Rejection
    A->>D: Record decision and keep committed amounts
  else Conflict or invalid input
    A-->>H: Structured error and, where relevant, stale proposal
  end
~~~

## HTTP surface

| Route | Responsibility | Handler or service |
| --- | --- | --- |
| GET /healthz, /readyz, /v1/ops/metrics | Liveness, rule-pack readiness, restricted metrics | api/app.py |
| GET /v1/loans, /v1/loans/{loan_id} | Scope-first cursor pagination, current version, blockers and capabilities | api/app.py and loans.py |
| POST /v1/loans/{loan_id}/artifacts | Accept and quarantine bounded evidence with a job ID | artifacts.upload |
| GET /v1/artifacts/{artifact_id}/evidence, /content | Scoped lineage or a short-lived, identity-bound attachment link | artifacts.evidence and artifacts.content |
| POST /v1/loans/{loan_id}/evaluations, GET /v1/evaluations/{evaluation_id} | Evaluate current accepted snapshot or read a pinned historical result | evaluations.py |
| GET and POST /v1/loans/{loan_id}/proposals, GET /v1/proposals/{proposal_id} | Read, create and inspect a version-bound proposal | proposals.py |
| POST /v1/proposals/{proposal_id}/decisions | Restricted approval or rejection, recheck, idempotency and receipt | proposals.decide |
| POST /v1/loans/{loan_id}/tasks, GET /v1/tasks/{task_id}, POST /v1/tasks/{task_id}/submissions | Scoped evidence request and validated reply | tasks.py |
| GET /v1/loans/{loan_id}/audit, /audit/verify | Page audit events or verify the stored chain against its local head | audit.py |
| GET /v1/jobs/{job_id} | Scoped durable work status and checkpoint | api/app.py |
| GET /v1/loans/{loan_id}/events | Authenticated SSE with explicit cursor or Last-Event-ID | api/app.py and events.py |
| POST /v1/demo/runs | Create separately identified synthetic fixture loans | seed.py, demo mode only |

The decision API requires Idempotency-Key. Proposal creation and task submission support optional keys. Artifact intake uses content deduplication within a loan. Evaluations deduplicate identical inputs. The RFC's uniform idempotency-key convention for every mutating route is only partially implemented and would require an API compatibility decision. The schema and recorded requests are available in [OpenAPI](openapi.json) and [observed examples](../evidence/backend-audit/api-examples.json).

## Boarding and inbound servicing assist (PRD §16–§19)

Backend only; the browser workspace does not expose these yet, and the `servicing_specialist` identity (`specialist-sam`) is left out of browser sandbox sessions. Nothing here moves money, changes loan terms or sends a message.

| Route | Responsibility | Handler or service |
| --- | --- | --- |
| GET /v1/loans/{loan_id}/status | Tier R `retrieve_authorized_loan_status`: version, `state_digest`, lifecycle stage, cure and APR figures (bps as exact decimal strings), `calc_receipt_id` | queries.loan_status |
| GET /v1/capability-tiers | The nine PRD capabilities, their tier (R / D / C) and whether the caller may use each | queries.capability_tiers |
| POST /v1/proposals/{proposal_id}/decisions | Optional `expected_state_digest`; a mismatch with the proposal's or current state is 409 `STALE_STATE` | proposals.decide |
| POST /v1/boarding/closing-confirmations | Verify an Ed25519-signed `ClosingConfirmedExternalEvent`, recompute every checklist item and escrow, open the servicing account, emit `servicing.relationship_activated` | boarding.ingest |
| POST /v1/demo/settlement-simulator/loans/{loan_id}/confirmations | Synthetic external issuer that signs a confirmation (demo mode only; key is process-local) | boarding.simulate_confirmation |
| GET /v1/loans/{loan_id}/payment-schedule | Deterministic Decimal amortization with `calc_receipt_id`; 409 `NOT_BOARDED` before boarding | boarding.payment_schedule |
| GET /v1/servicing/accounts, /accounts/{id} | Boarded accounts in scope, with consents, cases and callbacks | boarding.list_accounts, servicing.get_account |
| POST /v1/servicing/accounts/{id}/consents, /consents/{id}/revocations | Consent registry; STOP / do-not-contact revokes all consents and cancels scheduled callbacks in one transaction | servicing.grant_consent, revoke_consent |
| POST /v1/servicing/hardship-reports | Idempotent Form 710 intake; `DRAFT_INCOMPLETE` with exact missing items, never inferred | servicing.submit_hardship |
| POST /v1/servicing/assistance-cases, GET /{id}, POST /{id}/reviews | Case for human review with Reg X clocks; 403 `POLICY_D2_1_01` (audited) unless borrower-initiated or ≥30 days past due | servicing.create_case, review_case |
| POST /v1/servicing/callback-requests | Number on file only; consent, 8 AM–9 PM borrower-local window, 3 per case | servicing.request_callback |
| POST /v1/servicing/outreach-drafts | Versioned templates; relief-promise language refused (`PROMISE_LANGUAGE_BLOCKED`); `PENDING_HUMAN_REVIEW`, never sent | servicing.draft_outreach |

Evaluations now also return `regulatory_accuracy`: the APR test (1/8 point, or an APR that follows from a finance charge treated as accurate under 12 CFR 1026.22(a)(4)-(5); outside those a new three-business-day waiting period) reported separately from the finance-charge test ($100 understatement; correction required). Trusted production issuers are configured with `SETTLEMENT_ISSUER_KEYS=key_id:issuer:base64-public-key,…`. Business-day clocks skip weekends but not federal holidays.

## RFC-001 traceability and gaps

| Sections | Status in this checkout | Evidence or remaining work |
| --- | --- | --- |
| 01–02 · Executive decision, product and scope | Implemented for the synthetic slice | Lender, title, insurance, arbiter and human-review responsibilities are separate. The current actor model is seeded and simulated. |
| 03–04 · Architecture, stack, repo | Implemented locally | One backend Python package and a worker preserve the specified boundaries. The frontend is static JavaScript served same-origin. The product checkout is separate. |
| 05 · Domain and schema | Implemented for the core | Composite tenant relations in the main records. Counterparty assignment is expressed through tasks and membership. Proposed standalone organizations, provider invitations and RLS remain partial or absent. |
| 06 · Workflow consistency | Implemented and repaired | Loan/version and active evaluation gates, immediate disclosure hold, stale proposal and stale task protection, readback-only uncertainty. No production delivery workflow. |
| 07–08 · Finance and evidence | Verified for the fixed synthetic corpus | Tests assert $495 and $120, $615 cure, separate $495 understatement and regular APR display. Odd periods, ARM, changing baseline eligibility and legal re-disclosure timing are outside the executable corpus. PDF extraction/OCR is absent. |
| 09 · Taint and agent safety | Implemented for the synthetic lane, partial for production | Deterministic JSON projection and source provenance, conservative URL behavior and policy-denied payment destination mutation. No model, sandboxed extractor or independent DLP. The PDF screening is basic and does not establish arbitrary PDF safety. |
| 10 · Human approval and audit | Verified locally | Separate human intent, concurrent decision tests, rollback and independent audit verifier. Production MFA, retention, signed external checkpoints and WORM are absent. |
| 11 · API and frontend | Backend verified, frontend partially verified | OpenAPI, structured errors, cursor validation and same-origin browser flow. No generated TypeScript client or secure PDF region viewer. Frontend relies on polling rather than the SSE route. |
| 12 · Participants and integrations | Simulated participants verified, external integration deferred | No LOS/vendor, consent-token invitation service, MCP/A2A or production outbound adapter. |
| 13 · Durable execution | Repaired and verified locally on both databases | Atomic outbox claims, retry budget and expired-claim readback, job leases and stale-version skips. Production throughput, queue operations UI and provider-specific reconciliation remain open. |
| 14 · Security and deployment | Local-loopback proof | Demo credentials fail when demo mode is off. No production identity, RLS, private hosting, disaster recovery, real data or penetration-test approval. Logs avoid raw request paths and unforeseen exception payloads. |
| 15 · Synthetic scenarios | Verified | A finance, B insurance, C untrusted wire and the separate $1,261 → $800 regression. See the scenario report. |
| 16 · Runtime acceptance | Evidence attached | Pytest, scenario assertions, standalone audit verification, local timings and browser captures. No production SLA or physical-device claim. |
| 17 · Milestones B0–B5 | B0–B3 synthetic, B4 partial, B5 pending | Running experiments prove the local slice. Full browser scenario coverage, evidence viewer, pilot authorizations and production controls are separate. |
| 18 · Risks and sources | Open | Independent rule-pack, compliance, lender-access, security, retention and commercial validation remain external decisions. |
| 19 · API examples | Observed examples supplied | JSON and OpenAPI are generated from local execution and distinguish minor units, version and server-issued intent. |
| 20 · Review gates | G1 local source, G2 synthetic core, G3 local authorization, G4 synthetic workflow, G5 partial, G6 pending | G5 has desktop/mobile flagship evidence. Full review and G6 production authorization remain outside this repair. |

## Verification and repeatable commands

From the repository root with Python 3.13 and the pinned project dependencies:

~~~powershell
uv sync --locked --extra postgres
uv run python -m pytest
.\tools\verify_postgres.ps1
uv run python tools/run_scenarios.py --out evidence/backend-audit
uv run python tools/verify_live_browser.py --out evidence/backend-audit
uv run python tools/serve_demo.py
~~~

The browser script uses Playwright and installed Chrome. On this workstation the existing Playwright packages are available by setting MORTGAGE_PLAYWRIGHT_SITE to the DevOS Python environment's Lib/site-packages. The browser and scenario jobs use disposable SQLite databases. The PostgreSQL script uses a pinned official PostgreSQL 16.16 image, a temporary loopback port, and one isolated schema per database test. It removes its container when done. The demo launcher preserves the default run on restart. Use its --new-run option for a separate synthetic database.

- 138 tests passed in the default SQLite run. The 138-test suite also passed with PostgreSQL-backed integration fixtures. [SQLite JUnit](../evidence/backend-audit/sqlite-tests.xml) · [PostgreSQL JUnit](../evidence/backend-audit/postgres-tests.xml)
- All 27 scenario assertions and four independently verified audit chains passed. Windows fixture p95 was 0.844 ms for the pure arbiter over 1,000 warmed evaluations and 4.56 ms for the 200-read in-process API sample. [Scenario report and timing](../evidence/backend-audit/scenario-report.json)
- [Browser results](../evidence/backend-audit/browser.json), [desktop](../evidence/backend-audit/browser-desktop.png), [mobile](../evidence/backend-audit/browser-mobile.png)
- [Audit verifier](../tools/verify_audit.py) and [repair regression tests](../tests/integration/test_backend_repair.py)
