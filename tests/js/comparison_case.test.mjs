import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { readinessLabel } from "../../frontend/lib/format.js";

globalThis.document = { addEventListener() {}, querySelector: () => null, documentElement: { dataset: {} } };
globalThis.location = { origin: "http://verdict.test", hash: "" };

const loan = { loan_id: "loan-abc", external_ref: "SYN-VERIFY-1", readiness: "COMPARISON_ONLY", version: 1, snapshot: { disclosures: {} } };

test("a comparison case says so and shows no closing figures, only the way back and its documents", async () => {
  const { frame } = await import("../../frontend/shared/ws/screens/investigation-frame.js");
  const { documents } = await import("../../frontend/shared/ws/screens/investigation-record.js");
  const { caseAmounts } = await import("../../frontend/shared/ws/presentation.js");
  assert.equal(readinessLabel("COMPARISON_ONLY"), "Comparison only");
  const html = frame({ loan, evaluation: null, findings: [], tasks: [], proposals: [], audit: [], artifacts: [] }, "documents");
  assert.match(html, /class="btn btn--primary" href="#\/verify\/loan-abc">Open comparison/);
  assert.doesNotMatch(html, /cure|APR|Loan Estimate|Reconcil/i);
  const listed = documents({ loan, artifacts: [{ artifact_id: "art-1", kind: "loan_estimate", state: "EVIDENCE_ONLY",
    received_at: "2026-01-01T00:00:00Z", source: "upload:le.pdf" }] });
  assert.match(listed, /data-inspect-artifact="art-1"/);
  assert.doesNotMatch(listed, /Enter Loan Estimate|held|upload-form/i);
  assert.match(caseAmounts(loan), /Not calculated/);
});

test("only a person's check is reported as one", async () => {
  const { reviewWords } = await import("../../frontend/shared/ws/screens/verify.js");
  for (const status of ["PENDING", "VALIDATED"]) assert.equal(reviewWords({ review_status: status, extraction_status: "extracted" }), "Read, not confirmed");
  assert.equal(reviewWords({ review_status: "confirmed", extraction_status: "extracted" }), "Confirmed by a person");
  assert.equal(reviewWords({ review_status: "PENDING", extraction_status: "ambiguous" }), "Unclear in the document");
});

test("Verify creates its case for comparison and never says everything is clear", async () => {
  const source = await readFile(new URL("../../frontend/shared/ws/screens/verify.js", import.meta.url), "utf8");
  assert.match(source, /purpose: "COMPARISON"/);
  assert.doesNotMatch(source, /No fields require your attention|Pending entries still need/);
});
