import assert from "node:assert/strict";
import test from "node:test";

globalThis.document = { addEventListener() {}, querySelector: () => null, documentElement: { dataset: {} } };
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


test("fee keys survive reordered rows and never impute amounts", () => {
  const pdf = (kind, entries) => ({ kind, fields: entries.flatMap(([fee_key, amount_minor, status], i) =>
    Object.entries({fee_key, amount_minor}).map(([part, normalized_value]) => ({
      source_region:{json_pointer:`/${kind}/fees/${i}/${part}`}, normalized_value,
      extraction_status: part === "amount_minor" && status || "extracted", taint:{sensitivity:"internal"}
    }))) });
  const rows = disclosureRows(pdf("loan_estimate", [["title",150000],["copy",1],["copy",2],["tax",21]]),
    pdf("closing_disclosure", [["processing",49500],["tax",24,"ambiguous"],["title",170000],["copy",1]]));
  const get = name => rows.find(row => row.name === name);
  assert.equal(get("title").after - get("title").before, 20000);
  assert.equal(get("processing").before, null);
  assert.equal(get("processing").oneSide, "Second PDF only");
  assert.equal(get("copy").comparable, false);
  assert.equal(get("tax").after, null);
});


test("closing package escapes case text and omits private task notes", async () => {
  const {closingReview} = await import("../../frontend/shared/ws/screens/investigation.js");
  const html = closingReview({external_ref:"<script>bad</script>",version:2,readiness:"HELD",snapshot:{}},
    {amounts:{trid_cure_shortfall_minor:321},findings:[],evaluation_id:"evaluation",result_hash:"result"},
    [], [{kind:"INSURANCE_BINDER", state:"REJECTED", instructions:"do not copy"}], [], [],
    {checked:4,head_hash:"head"});
  assert.match(html, /\$3\.21/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>|do not copy/);
  assert.match(html, /Funding is disabled/);
});

test("standard PDF fees require matching unambiguous sections and labels", () => {
  const pdf = (kind, section, amount_minor) => ({kind,
    fields:Object.entries({section, label:"Recording", amount_minor}).map(([key,normalized_value]) => ({
      source_region:{json_pointer:`/${kind}/fees/0/${key}`}, normalized_value,
      extraction_status:"extracted", taint:{sensitivity:"internal"}
    }))});
  const first = pdf("loan_estimate","E",4500);
  const second = pdf("closing_disclosure","E",4600);
  assert.equal(disclosureRows(first,second)[0].changed,true);
  assert.deepEqual(disclosureRows(first,pdf("closing_disclosure","A",4600)),[]);
  first.fields.push(...first.fields);
  assert.deepEqual(disclosureRows(first,second),[]);
});

test("the closing package names events and times in plain words", async () => {
  const { closingReview } = await import("../../frontend/shared/ws/screens/investigation.js");
  const html = closingReview({ external_ref: "SYN-1", version: 2, readiness: "HELD", snapshot: {} },
    { amounts: {}, findings: [], evaluation_id: "e", result_hash: "r" },
    [{ kind: "closing_disclosure", state: "APPLIED", sha256: "a".repeat(64) }], [], [],
    [{ seq: 1, occurred_at_utc: "2026-12-24T11:33:04.187974Z", event_type: "evaluation.completed", event_id: "aud-1" }],
    { checked: 1, head_hash: "head" });
  assert.match(html, />Evaluation Completed</);
  assert.match(html, />2026-12-24 11:33:04</);
  assert.match(html, /<td class="long"[^>]*>a{64}</);
});

test("a fee failure that the recorded credit covers asks for no correction", async () => {
  const { correction } = await import("../../frontend/shared/ws/screens/investigation-record.js");
  const view = (blocking, shortfall) => correction({ tasks: [], proposals: [],
    loan: { version: 4, readiness: blocking ? "HELD" : "REVIEW_READY", snapshot: { cure_credit_minor: 61500 }, workflow: {} },
    evaluation: { evaluation_id: "e", amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: shortfall } },
    findings: [{ rule_id: "TRID_ZERO", status: "FAIL", blocking }] }, { ready: !blocking, prepare: blocking });
  assert.match(view(false, 0), /<h2>No fee correction is needed on this version/);
  assert.match(view(true, 61500), /<h2>Prepare correction against this version/);
});

test("the review package says what changed, why something was refused, and what a counterparty answered", async () => {
  const { closingReview } = await import("../../frontend/shared/ws/screens/investigation.js");
  const html = closingReview({ external_ref: "SYN-1", version: 5, readiness: "REVIEW_READY", snapshot: {} },
    { evaluation_id: "ev", result_hash: "r", amounts: {}, apr: {}, findings: [
      { rule_id: "TRID_ZERO", status: "FAIL", blocking: false, intermediates: {}, summary: "fees moved" }] },
    [{ kind: "closing_disclosure", state: "REJECTED", reason: "the case already has revision 2", sha256: "a" }],
    [{ kind: "TITLE_FEE_REVISION", state: "VALIDATED", submissions: [{ submission_id: "sub-1", reasons: [],
      fields: { fee_key: "title_settlement_fee", amount_minor: 112000, reason: "<b>second</b>", open_exception: null } }] }],
    [{ action_type: "CORRECTION", expected_version: 3, status: "REJECTED", proposal_id: "p1", status_reason: "EVIDENCE_INSUFFICIENT",
      preview: { changes: [{ path: "disclosures.cd.fees.title_settlement_fee.amount_minor", before: 125000, after: 80000 }] } }],
    [], { checked: 1, head_hash: "h" });
  const text = html.replace(/<style>.*?<\/style>/s, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(text, /Title Settlement Fee: \$1,250\.00 to \$800\.00/);
  assert.match(text, /Rejected: Evidence Insufficient/);
  assert.match(text, /Rejected: the case already has revision 2/);
  assert.match(text, /Amount \$1,120\.00/);
  assert.match(text, /&lt;b&gt;second&lt;\/b&gt;/);
  assert.match(text, /Covered by the recorded credit/);
  assert.doesNotMatch(text, /null|undefined|\[object/);
});

test("official forms pair a fee by the name the server gives it, not by the printed label", () => {
  const pdf = (kind, label, amount_minor) => ({kind,
    fields: Object.entries({section: "B", label, amount_minor}).map(([key, normalized_value]) => ({
      source_region: {json_pointer: `/${kind}/fees/0/${key}`}, normalized_value,
      ...(key === "label" ? {fee_name: "B:appraisal fee"} : {}),
      extraction_status: "extracted", taint: {sensitivity: "internal"},
    }))});
  const [row] = disclosureRows(pdf("loan_estimate", "Appraisal Fee", 42500), pdf("closing_disclosure", "Appraisal Fee to Smith Inc.", 40500));
  assert.equal(row.name, "Appraisal Fee to Smith Inc. · Section B");
  assert.equal(row.after - row.before, -2000);
});

test("cash paid to the borrower is never described as cash to bring", async () => {
  const {cashHeadline} = await import("../../frontend/shared/ws/screens/verify.js");
  const say = (before, after) => cashHeadline({before, after, comparable: true});
  assert.equal(say(-2490100, -2967743), "$4,776.43 more paid to you at closing");
  assert.equal(say(-2967743, -2490100), "$4,776.43 less paid to you at closing");
  assert.equal(say(1605400, 1414726), "$1,906.74 less cash to close");
  assert.equal(say(50000, -20000), "You receive $200.00 instead of bringing $500.00");
  assert.equal(say(-20000, 50000), "You bring $500.00 instead of receiving $200.00");
  assert.equal(say(-20000, 0), "$200.00 less paid to you at closing");
  assert.equal(say(0, 50000), "$500.00 more cash to close");
  assert.equal(say(5, 5), "Cash to close is unchanged");
  assert.equal(cashHeadline(undefined), "Cash to close needs confirmation");
});
