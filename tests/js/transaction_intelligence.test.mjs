import assert from "node:assert/strict";
import test from "node:test";

globalThis.document = { querySelector: () => null, documentElement: { dataset: {} } };
const { revisionMovement } = await import("../../frontend/shared/ws/screens/revision-comparison.js");
const { requests } = await import("../../frontend/shared/ws/screens/investigation-record.js");

test("revision movement preserves signed cents, percentage points and unavailable values", () => {
  assert.equal(revisionMovement(1605400, 1414726), "−$1,906.74");
  assert.equal(revisionMovement(0, 1), "+$0.01");
  assert.equal(revisionMovement("7.00000001", "7.00000002", "rate"), "+0.00000001 pp");
  assert.equal(revisionMovement("7.12", "7.10", "rate"), "−0.02 pp");
  assert.equal(revisionMovement(null, 0), "—");
  assert.equal(revisionMovement(undefined, "7.00", "rate"), "—");
});

test("submission receipt and reassessment stay distinct from a resolved finding", () => {
  const task = { task_id: "task-binder", kind: "INSURANCE_BINDER", state: "VALIDATED",
    finding_id: "fnd-binder", submissions: [{ submission_id: "sub-binder", state: "VALIDATED", applied_version: 3 }] };
  const loan = { loan_id: "loan-demo", version: 3 };
  const findings = [{ finding_id: "fnd-binder", rule_id: "HAZARD_INSURANCE" }];
  const actions = { request: true, reconcile: true };
  const before = requests({ loan, tasks: [task], findings, evaluation: { loan_version: 2 } }, actions);
  assert.match(before, /awaiting reassessment/);
  assert.match(before, /Reconcile current revision/);
  assert.match(before, /#\/loans\/loan-demo\/examine\/fnd-binder/);
  assert.match(before, /data-submission="sub-binder"/);
  const after = requests({ loan, tasks: [task], findings: [], evaluation: { loan_version: 3 } }, actions);
  assert.match(after, /Linked historical finding/);
  assert.match(after, /reconciliation recorded at v3/);
  assert.doesNotMatch(after, /awaiting reassessment|Resolved/);
  const unavailable = requests({ loan: { ...loan, latest_evaluation_id: "eval-demo" },
    tasks: [task], findings, evaluation: null }, actions);
  assert.match(unavailable, /reassessment status unavailable/);
  assert.doesNotMatch(unavailable, /awaiting reassessment/);
});
