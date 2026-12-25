# Backend handoff — rounds 12–20 (isolated refinement candidate)

Everything here is additive or corrective. No existing field was renamed or removed, and no route
disappeared. Values below are illustrative synthetic examples, not fixture requirements.

## 1. Disclosure intake now has one authority

`readiness` / `readiness_reason` on a loan are **derived from intake state**, not from whatever the last
writer stored. The rule, applied identically by the case view, the list filter and the evaluation gate:

| Latest closing-disclosure upload | Case held? | `workflow.disclosure_state` |
| --- | --- | --- |
| none | no (the case has no disclosure requirement yet) | `null` |
| `QUARANTINED` (worker has not processed it) | yes | `QUARANTINED` |
| `EVIDENCE_ONLY` (unreadable/unsupported, needs a human) | yes | `EVIDENCE_ONLY` |
| `REJECTED`, **no** accepted document of record | yes | `REJECTED` |
| `REJECTED`, accepted document **already of record** | **no** | `REJECTED` |
| `APPLIED` | no | `APPLIED` |

The last row of the "rejected" cases is the correction: re-uploading an accepted document after a bad upload
no longer leaves the case stranded, and no endpoint "clears" a hold — the state is recomputed from intake.

`GET /v1/loans/{loan_id}` (workspace mode) now carries the reason and the recoverable action:

```json
{
  "loan_id": "loan-7f3c",
  "version": 3,
  "readiness": "HELD",
  "readiness_reason": "REQUIRED_DISCLOSURE_UNRESOLVED",
  "workflow": {
    "stage": "DISCLOSURE_PROCESSING_OR_REVIEW",
    "next_action": "UPLOAD_ARTIFACT",
    "next_action_for_role": "UPLOAD_ARTIFACT",
    "actionable_by_me": true,
    "responsible_role": "closer",
    "missing_information": [],
    "blockers": ["REQUIRED_DISCLOSURE_UNRESOLVED"],
    "available_operations": ["CREATE_TASK", "UPLOAD_ARTIFACT"],
    "required_version": 3,
    "required_evaluation_id": null,
    "disclosure_state": "REJECTED",
    "disclosure_reasons": ["artifact refers to a different loan"]
  }
}
```

`stage` keeps its published names (`DISCLOSURE_PROCESSING_OR_REVIEW`, `LOAN_ESTIMATE_REQUIRED`,
`CLOSING_DISCLOSURE_REQUIRED`, `RECONCILIATION_REQUIRED`, `EXCEPTION_REVIEW`, `REVIEW_READY`,
`INDEPENDENT_APPROVAL`, `EXTERNAL_REVIEW_READY`). Treat `next_action` + `actionable_by_me` as the button:
do not re-derive the stage from `readiness`, `latest_evaluation_id` or proposal lists.

## 2. Counterparty submission receipts (new)

`POST /v1/tasks/{task_id}/submissions` now returns `receipt_url`. The receipt is a server record, readable
later from any fresh session by the counterparty that submitted it, and by lender staff who can read the loan.

```
GET /v1/tasks/task-4d21/submissions/sub-9a02
Authorization: Bearer op_…            (the submitting counterparty, or lender staff)
```

```json
{
  "submission_id": "sub-9a02",
  "task_id": "task-4d21",
  "kind": "INSURANCE_BINDER",
  "state": "VALIDATED",
  "reasons": [],
  "submitted_by": "principal-insurer-ivy",
  "received_at": "2026-12-04T18:02:11.418553Z",
  "fields": {
    "binder_status": "BOUND",
    "coverage_amount_minor": 42000000,
    "annual_premium_minor": 150000,
    "effective_date": "2026-12-10"
  },
  "applied_to_version": 4,
  "task_state": "VALIDATED",
  "receipt_source": "SERVER_RECORD",
  "simulated_counterparty": true
}
```

- `received_at` is the server's stored timestamp; `fields` are the fields the server accepted, not a client echo.
- `applied_to_version` is omitted for task-scoped (least-privilege) counterparty credentials.
- Another counterparty, a different `task_id`, or an unknown `submission_id` all return `404` — indistinguishable.
- An **expired task** still returns its receipts (`task_state: "EXPIRED"`). Expiry is not revocation.
- A **revoked credential** returns `401`. Revoking the counterparty's sessions does not delete the lender's copy.
- `state` is `VALIDATED` or `REJECTED`; `reasons` explains a rejection in the same words the submit response used.

## 3. Financial findings now document their explanation

`GET /v1/evaluations/{evaluation_id}` already passed the arbiter's explanation through; the OpenAPI schema now
declares it, so it is discoverable rather than folklore:

| Field | Meaning |
| --- | --- |
| `rule_id`, `rule_version`, `severity` | which rule ran, at which version |
| `summary` | the rule's own sentence, including any recorded cure |
| `inputs` | the source values compared (disclosed vs computed), integer minor units or decimal strings |
| `intermediates` | the calculation: per-fee lines, totals, caps, deltas, tolerance, solver trace |
| `amount_minor` | the finding's own amount (an outstanding shortfall, not a historical one) |
| `applicability` | whether the rule applied, and why |
| `evidence_refs` | pointers into the snapshot, e.g. `cd.fees.transfer` |
| `state` | finding lifecycle for **this** evaluation: `OPEN`, `EVIDENCE_REQUESTED`, `DISPUTED`, `RESOLVED`, `SUPERSEDED`, `CLOSED` |

Historical versus outstanding: an evaluation is immutable. After a cure is recorded, the earlier evaluation's
`TRID_ZERO` stays `FAIL` (with `state` moving to `RESOLVED`) while the current evaluation's `TRID_CURE` is `PASS`
with `intermediates.shortfall_minor == 0`. Render `amount_minor` from the **current** evaluation only; use the
older evaluation for history. `is_current` on the evaluation tells you which one governs.

## 4. Errors you can rely on

| Code | HTTP | Meaning |
| --- | --- | --- |
| `REQUIRED_DISCLOSURE_UNRESOLVED` | 409 | the case is held by disclosure intake; see `workflow.disclosure_reasons` |
| `ESTIMATE_REQUIRED` | 409 | a Closing Disclosure needs a Loan Estimate first |
| `STALE_VERSION` | 409 | `expected_version` is no longer current; re-read the case |
| `PROPOSAL_STALE` | 409 | the proposal's version or evaluation no longer matches |
| `TASK_NOT_OPEN` | 409 | the task was already answered, or is expired |
| `TASK_STALE` | 409 | the loan changed what the task asked about; reissue it |
| `ARTIFACT_MALFORMED` / `ARTIFACT_MIME` / `ARTIFACT_SIZE` | 422 | intake refused the upload before storing it |
