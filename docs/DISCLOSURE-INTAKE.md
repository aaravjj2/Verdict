# Try a disclosure review in Verdict

Verdict is a B2B2C closing coordination product. The lender workspace gives
staff a place to collect evidence and review discrepancies. The sandbox lets
one person switch among synthetic roles to see the handoff. Use synthetic files
and keep the lender's existing system as the source of record for closing.

## Start the workspace

From the Verdict checkout with Python 3.13 and uv installed:

```powershell
uv sync --locked --python 3.13
uv run --locked python tools/serve_demo.py --port 8001 --new-run
```

Open [the local workspace](http://127.0.0.1:8001/workspace/) and select **Start an
isolated session**. The command runs the API, frontend, and background worker.
Keep it running while uploading documents. Opening the HTML file directly
cannot process uploads.

## Follow one case from upload to review

1. Leave **Ana (demo closer)** selected. Open **Try the guided walkthrough** from
   the dashboard. Choose **SYN-A-0001** and click **Open upload**.
2. Select either supplied Closing Disclosure under **Synthetic sample**. To
   test file upload, click **Download selected sample**, then choose that file
   under **Or a local JSON or PDF file**. Click **Upload to quarantine**.
3. Wait for **Disclosure results**. Check the extracted values, source page
   or JSON path, document hash, and applied loan version. Open **Review in
   Compliance** for the full findings and evaluation history.
4. If testing a correction, use **Prepare correction proposal**, review its
   exact changes, and submit it. Switch to **Ben (demo approver)** to review
   that proposal independently. The audit trail records each step.

Use a fresh isolated session when comparing the two file formats. The same
exact file uploaded again to the same loan returns the existing artifact ID.

| Test file or scenario | Expected result |
| --- | --- |
| [Scenario A JSON](../fixtures/synthetic/scenario_a/closing_disclosure.json) | Version 2 is held. $495 zero-tolerance increase plus $120 from the 10% bucket gives a $615 required cure. The $495 finance-charge understatement is separate. |
| [Scenario A text PDF](../fixtures/synthetic/scenario_a/closing_disclosure.pdf) | Same results, with PDF page provenance on extracted fields. |
| Change the JSON processing fee from `49500` to `49600` cents and upload in a fresh session | The engine recalculates the tolerance cure to $616. |
| Upload the Scenario A file to SYN-B-0002 | Rejected for the mismatched loan reference. No loan version is created. |
| Upload a scan or a PDF outside the supported text layout | Stored as evidence for manual review. The case stays held; no terms are applied. |

## Prepare another synthetic file

Start from the sample JSON and keep the existing `artifact_kind`,
`synthetic`, `loan_external_ref`, and `closing_disclosure` structure. Use
integer cents for amounts and a decimal string for APR. Keep stable fee keys and
supply the applicable classifications explicitly. A Closing Disclosure must match
an existing case with a Loan Estimate baseline for comparison.

Produce a new test PDF from the same JSON:

```powershell
uv run --locked python tools/make_disclosure_pdf.py .\my-synthetic-disclosure.json .\my-synthetic-disclosure.pdf
```

The supported PDF layout uses selectable text, starts with
`VERDICT SYNTHETIC CLOSING DISCLOSURE 1`, and carries labeled loan reference,
revision, issue date, disclosed APR, finance charge, amount financed, and fee
rows. See the sample PDF for the exact layout. Files are limited to 1 MB,
eight PDF pages, and 80 fee rows. Unknown layouts, encrypted files, and scans
need a structured export. The worker never infers missing PDF values or uses
OCR or a model.

## Forms in the official layout

A Loan Estimate or Closing Disclosure in the regulator's own layout, with selectable text, can be read in **Verify
Documents**. It is recorded as evidence for a person and never changes a case. The completed CFPB samples in
`benchmark/source-documents/cfpb/` are used as tests (`tests/unit/test_official_forms.py`).

- Fees on two forms are paired by section and name, after leaving out what only one form prints: "to <provider>",
  text in parentheses and the monthly price. A fee whose name differs is listed under its own form, not guessed at.
  Fees that share a name are paired only when label and amount are the same.
- Cash to close is negative when the "To Borrower" box is marked. If the boxes are there and unclear, no value is given.
- An amount after a dash, and a row with several amounts, are left for a person to read. The aggregate adjustment is
  the one row read as negative.

A document read by an earlier version keeps the values recorded then. Upload it to a new case to read it again.

## Which intake states hold a case (authoritative)

`loans.disclosure_gate` decides, and every reader uses it: the case view, the list filter, the dashboard totals,
`/v1/approvals`, the work queue, evaluation, proposal creation/decision, boarding and the workflow projection.

The policy: **the document of record is the newest closing-disclosure upload that was not refused.** A refused
upload is not a disclosure at all — it can neither become the document of record, nor supersede an upload that
may still be applied, nor hide an intake that is still unresolved.

A structured Closing Disclosure is also refused, with the reason shown, when it is an earlier revision than the one
on the case, lists no fees, or has an issue date that is not a calendar date. The same revision number may be sent
again with a correction, and a document without a revision number is still accepted.

| Document of record (newest non-refused upload) | Held | Why |
| --- | --- | --- |
| none, and no upload at all | no | the case is simply pre-disclosure |
| none, because every upload was refused | yes | the case has nothing to proceed on; the refusal reasons are reported |
| `QUARANTINED` | yes | the worker has not finished with it |
| `EVIDENCE_ONLY` | yes | it could not be applied and needs a human |
| `APPLIED` | no | it became a loan version, even if a later upload was refused |

The newest upload's own state stays in `workflow.disclosure_state`; what governs the loan is
`workflow.disclosure_of_record_state` (null when every upload was refused).

The gate is derived on every read. There is deliberately no endpoint that clears a hold: a hold ends when
intake state changes (a new accepted upload, or the worker finishing), which is why a rejected upload can
never strand a loan that already has a valid document of record — and why a late, older ingest can no longer
replace a newer document, or a refused upload discard an upload that is still in flight.

Two consequences worth expecting: an upload still being processed stales a pending approval, and a later
refusal does not re-arm it (propose again); and a database written by the previous release is repaired once by
migration `0015_disclosure_hold_derived`, which re-derives readiness rows that release had persisted as
`REQUIRED_DISCLOSURE_UNRESOLVED`.
