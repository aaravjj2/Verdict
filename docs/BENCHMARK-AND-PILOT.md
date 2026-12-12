# V5 Synthetic Benchmark & Human Pilot Protocol

This document records **only verified, reproducible results** from the repository's synthetic test suites and specifies the protocol for a subsequent five-case human comparison against a general-purpose AI-assisted workflow (e.g., uploading mortgage PDFs to ChatGPT or Claude). No external model evaluations or human timing results have been fabricated.

## 1. Verified Synthetic Holdout Results

Source: [`tests/integration/test_closing_holdouts.py`](../tests/integration/test_closing_holdouts.py).

Independent worksheet assumptions (fixed-rate demo pack):
- Recording + title pool baseline: `$2,600.00` (permits up to `$260.00` growth in the 10% bucket).
- Only origination-fee changes enter the finance charge. Fixture tolerance threshold: `> $100.00`.
- Each Closing Disclosure PDF is generated from `fixtures/synthetic/scenario_a/loan.json` with fee rows **reversed** so row-index matching fails unless aligned by `fee_key`.

| Case | Origination Δ | Policy Δ | Settlement Δ | Expected cure | Finance-charge understatement | Failed checks | Result |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `file-1` | `$0.00` | `+$340.00` | `-$80.00` | `$0.00` | `$0.00` | None (`REVIEW_READY`) | Pass |
| `file-2` | `$0.00` | `+$260.01` | `$0.00` | `$0.01` | `$0.00` | `TRID_TEN`, `TRID_CURE` | Pass (1¢ overage) |
| `file-3` | `+$100.00` | `+$5.00` | `+$5.00` | `$100.00` | `$100.00` | `TRID_ZERO`, `TRID_CURE` | Pass (at $100 boundary) |
| `file-4` | `+$100.01` | `+$127.00` | `+$185.08` | `$152.09` | `$100.01` | `TRID_ZERO`, `TRID_TEN`, `TRID_CURE`, `FINANCE_CHARGE` | Pass (1¢ above $100 boundary) |
| `file-5` | `-$75.00` | `+$440.00` | `-$37.43` | `$142.57` | `$0.00` | `TRID_TEN`, `TRID_CURE` | Pass (mixed-sign fees) |

Verified invariants on every case:
- `release_allowed` remained `false`.
- `HELD` iff failed checks non-empty, else `REVIEW_READY`.
- Zero false findings and zero missed findings across all five holdout files (5/5 exact match).

Additional verified regression baselines (from `tests/unit/test_standard_disclosure.py`, `tests/unit/test_request_privacy.py`, and `docs/PRODUCTION-STATE.md`):
- Blank-form extraction (`cd_blank_model.pdf`): `/loan_amount_minor` and `/seller_credits_minor` are `None` with no fabricated source region (no row-number bleed such as `$3` or `$9`).
- Repository CFPB benchmark: `36/36` critical fields matched (recorded in `docs/PRODUCTION-STATE.md`).
- Counterparty instruction privacy: older requests with `origin_run_id` redact internal notes and report hashes on peer reads while retaining lender-side provenance.
- Single-transaction demonstration (`SYN-DEMO-0001`): resolves the `$615.00` cure shortfall and separate `$495.00` finance-charge understatement across LE/CD PDF intake, scoped counterparty binder submission, scenario preview, independent approval, and verified 25-event audit chain with funding disabled.

## 2. Where Verdict Differs from Ad-Hoc PDF Upload

The commercial target — **25–30% less hands-on work without additional material misses** — is **unvalidated**. Verdict's structural differentiator is not one-shot PDF Q&A; it is the **stateful, verifiable closing workflow**:

| Capability | Ad-hoc PDF upload (ChatGPT / Claude) | Verdict |
| --- | --- | --- |
| Exact minor-unit arithmetic & threshold boundaries | Probabilistic unless user verifies externally | Deterministic integer-cent arbiter (5/5 holdouts exact) |
| Reordered fee-line matching | Manual verification | Keyed matching (`fee_key`) or unique `section:label` |
| Missing vs `$0.00` distinction | Frequently conflated | Explicit `MISSING` / `AMBIGUOUS` vs `0` |
| Scoped counterparty evidence collection | Manual email copy/paste + redaction | Server-enforced field scope & origin redaction |
| Stale approval invalidation | Manual tracking across revisions | Version-locked proposals & hash-checked approvals |
| Closing review package | Unstructured chat transcript | Self-contained HTML package + verified audit chain |

## 3. Five-Case Human Pilot Protocol (Unrun)

**Objective:** Measure hands-on time, duplicate data entry, material discrepancy accuracy, and review-package completeness on identical synthetic files.

**Setup:**
- Recruit 1–2 mortgage closers or QA reviewers unfamiliar with Verdict.
- Use the five synthetic holdout pairs (`file-1` through `file-5`) plus one revised LE/CD pair and one stale-approval scenario.
- Randomize workflow order per participant (A = Verdict, B = general-purpose AI assistant + standard spreadsheet/email checklist).
- Keep ground truth hidden until scoring.

**Tasks per case:**
1. Identify every material fee discrepancy, cure shortfall, separate finance-charge understatement, and missing evidence item.
2. Prepare a counterparty evidence request without leaking internal lender notes or report references.
3. Draft the closing correction and route for independent approval (triggering at least one stale-version test).
4. Produce a final review package ready for an external compliance reviewer.

**Recorded metrics (never estimated):**
- Wall-clock hands-on time (seconds) per task and total.
- Manual interaction steps (clicks + pasted fields + switches between apps).
- Duplicate data entry count (number of times the same amount/identifier is re-typed).
- Material findings: true positives, false positives, false negatives.
- Exact dollar error (cents) on cure shortfall and finance-charge understatement.
- Stale-approval catch rate (pass/fail).
- Review-package completeness checklist (source hashes, event sequence, approval separation, funding-disabled statement).

**Decision rule:**
- If Verdict does not achieve the 25–30% hands-on time reduction with zero extra material misses, focus the product on the narrowest high-value step (deterministic fee/tolerance reconciliation + scoped counterparty request + audit-ready review package) rather than expanding UI surface area.
