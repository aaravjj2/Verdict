import assert from "node:assert/strict";
import test from "node:test";

globalThis.document = { addEventListener() {}, querySelector: () => null, documentElement: { dataset: {} } };
globalThis.location = { origin: "http://verdict.test", hash: "" };

test("a case without a current check says why the review cannot be downloaded", async () => {
  const { noCheckReason } = await import("../../frontend/shared/ws/guidance.js");
  const held = noCheckReason({ version: 3, readiness: "HELD", readiness_reason: "REQUIRED_DISCLOSURE_UNRESOLVED",
    workflow: { disclosure_reasons: ["PDF extraction is unavailable."] } });
  assert.match(held, /no current check/i);
  assert.match(held, /Closing Disclosure upload has not been accepted.*PDF extraction is unavailable/);
  assert.match(noCheckReason({ version: 3, readiness: "COLLECTING" }), /no check has been run on version 3/i);
});

test("the held Documents screen names the way back to the accepted file", async () => {
  const { documents } = await import("../../frontend/shared/ws/screens/investigation-record.js");
  const loan = { loan_id: "loan-abc", version: 2, readiness: "HELD", readiness_reason: "REQUIRED_DISCLOSURE_UNRESOLVED",
    workflow: { disclosure_state: "EVIDENCE_ONLY", disclosure_of_record_state: "EVIDENCE_ONLY" },
    snapshot: { disclosures: { le: {}, cd: { source_artifact_id: "art-1" } } } };
  const artifacts = [{ artifact_id: "art-1", kind: "closing_disclosure", state: "APPLIED", source: "upload:accepted.json",
    received_at: "2026-01-01T00:00:00Z" }];
  assert.match(documents({ loan, artifacts }), /send the accepted file again \(accepted\.json/);
  loan.snapshot.disclosures.cd = null;
  assert.doesNotMatch(documents({ loan, artifacts }), /send the accepted file again/);
});

test("New loan takes any term the server takes and writes the reference in capitals", async () => {
  const { toReference, validTerm } = await import("../../frontend/shared/ws/screens/newloan.js");
  assert.equal(toReference("syn-abc-1"), "SYN-ABC-1");
  for (const term of ["1", "12", "360", "600"]) assert.ok(validTerm(term), term);
  for (const term of ["", "0", "601", "12.5", "1e2", "-3"]) assert.ok(!validTerm(term), term);
});

test("a file intake gave up on is shown as failed, not as waiting for the worker", async () => {
  const { documents } = await import("../../frontend/shared/ws/screens/investigation-record.js");
  const reason = "Verdict could not read this file. Send the same file again.";
  const loan = { loan_id: "loan-abc", version: 1, readiness: "HELD", readiness_reason: "REQUIRED_DISCLOSURE_UNRESOLVED",
    workflow: { disclosure_state: "QUARANTINED", disclosure_of_record_state: "QUARANTINED", responsible_role: "closer",
      disclosure_reasons: [reason] }, snapshot: { disclosures: { le: {} } } };
  const artifacts = [{ artifact_id: "art-1", kind: "closing_disclosure", state: "QUARANTINED", reason,
    source: "upload:cd.json", received_at: "2026-01-01T00:00:00Z" }];
  const page = documents({ loan, artifacts });
  assert.match(page, /Send the same file again/);
  assert.match(page, /Failed/);
  assert.doesNotMatch(page, /Processing<|waiting on the server's intake worker|Waiting on the server's intake worker/);
});
