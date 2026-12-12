import assert from "node:assert/strict";
import test from "node:test";

globalThis.document = { querySelector: () => null, documentElement: { dataset: {} } };
const { revisionMovement } = await import("../../frontend/shared/ws/screens/revision-comparison.js");
const { requests } = await import("../../frontend/shared/ws/screens/investigation-record.js");
const { disclosureRows } = await import("../../frontend/shared/ws/screens/disclosure-studio.js");

test("revision movement preserves signed cents, percentage points and unavailable values", () => {
  assert.equal(revisionMovement(1605400, 1414726), "−$1,906.74");
  assert.equal(revisionMovement(0, 1), "+$0.01");
  assert.equal(revisionMovement("7.00000001", "7.00000002", "rate"), "+0.00000001 pp");
  assert.equal(revisionMovement("7.12", "7.10", "rate"), "−0.02 pp");
  assert.equal(revisionMovement(null, 0), "—");
  assert.equal(revisionMovement(undefined, "7.00", "rate"), "—");
});

test("disclosure comparison aligns known scalar aliases and leaves uncertain or sensitive values unavailable", () => {
  const field = (json_pointer, normalized_value, extra = {}) => ({
    source_region: { json_pointer }, normalized_value, extraction_status: "extracted",
    taint: { sensitivity: "internal" }, ...extra,
  });
  const left = { kind: "loan_estimate", fields: [
    field("/estimated_cash_to_close_minor", 1605400), field("/apr_pct", "7.10"),
    field("/estimated_closing_costs_minor", 1), field("/estimated_closing_costs_minor", 2),
    field("/loan_amount_minor", 40000000, { taint: { sensitivity: "restricted" } }),
  ] };
  const right = { kind: "closing_disclosure", fields: [
    field("/cash_to_close_minor", 1414726), field("/closing_disclosure/disclosed/apr_pct", "7.1"),
    field("/closing_costs_minor", 0), field("/loan_amount_minor", 40000000),
  ] };
  const rows = new Map(disclosureRows(left, right).map((row) => [row.name, row]));
  assert.equal(rows.get("Cash to close").changed, true);
  assert.equal(rows.get("APR").changed, false);
  assert.equal(rows.get("Closing costs").before, null);
  assert.equal(rows.get("Closing costs").after, 0);
  assert.equal(rows.get("Loan amount").earlier, null);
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

const { readAmount, matchesCorrection, inputRows } = await import("../../frontend/shared/ws/screens/scenario.js");

test("scenario handoff requires the exact authorized operation set and evaluation", () => {
  assert.equal(readAmount("100.01"), 10001);
  assert.equal(readAmount("0.1"), 10);
  for (const text of ["1e2", "1.001", "-2", "", "1,00"]) assert.throws(() => readAmount(text));
  const preview = { loan_id: "a", evaluation_id: "e", expected_version: 2, policy_preview: { allowed: true },
    suggested_ops: [{ op: "set_cure_credit", amount_minor: 61500 }] };
  const scenario = { loan_id: "a", evaluation_id: "e", loan_version: 2, inputs: { cure_credit_minor: 61500 } };
  assert.ok(matchesCorrection(preview, scenario));
  assert.ok(!matchesCorrection(preview, { ...scenario, evaluation_id: "other" }));
  assert.ok(!matchesCorrection(preview, { ...scenario, inputs: { ...scenario.inputs, lender_credit_minor: 1 } }));
  assert.ok(!matchesCorrection({ ...preview, policy_preview: { allowed: false } }, scenario));
});

test("input movements preserve eight-place rates, missing credits and a single cent", () => {
  const fields = [["note_rate_pct", "Rate", "6.00000001"], ["cure_credit_minor", "Credit", 1999], ["lender_credit_minor", "Lender", null]];
  assert.deepEqual(inputRows(fields, {note_rate_pct:"6.00000002", cure_credit_minor:2000, lender_credit_minor:0})
    .map(row => row.change), ["+0.00000001 pp", "+$0.01", "—"]);
});

test("borrower comparisons exclude uncertain and missing amounts but keep zero", async () => {
  const { comparableChange } = await import("../../frontend/shared/ws/screens/verify.js");
  const item = {before:0, after:1, before_status:"confirmed", after_status:"extracted"};
  assert.ok(comparableChange(item));
  assert.ok(!comparableChange({...item, after_status:"ambiguous"}));
  assert.ok(!comparableChange({...item, before:null}));
});
