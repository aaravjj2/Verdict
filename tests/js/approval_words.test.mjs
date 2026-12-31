// The approver's screen: why the credit and the term corrections differ, plain words, ids kept in the receipt.
//
// Run: node --test tests/js/approval_words.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

const element = () => ({ innerHTML: "", dataset: {}, isConnected: true, classList: { toggle() {} }, addEventListener() {},
  setAttribute() {}, scrollIntoView() {}, focus() {}, querySelector: () => null, querySelectorAll: () => [] });
const nodes = new Map();
const byId = (id) => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); };
globalThis.document = { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: byId,
  createElement: () => ({}), documentElement: { dataset: {} }, activeElement: null, body: {} };
globalThis.location = { origin: "http://verdict.test", hash: "#/approvals", search: "", hostname: "verdict.test", replace() {} };
globalThis.window = { scrollTo() {}, addEventListener() {} };
globalThis.matchMedia = () => ({ matches: true });

let version, credit, feeOps = [];
const terms = (key, before, after) => ({ path: `disclosures.cd.disclosed.${key}`, before, after });
const answer = (path) => {
  if (path === "/v1/approvals") return { items: [{ proposal_id: "prop-1", loan_id: "l1", status: "PENDING_REVIEW", action_type: "CORRECTION", expected_version: 3, can_decide: true }] };
  if (path === "/v1/proposals/prop-1") return { proposal_id: "prop-1", loan_id: "l1", status: "PENDING_REVIEW", action_type: "CORRECTION", expected_version: 3,
    evaluation_id: "eval-old", intent_hash: "hash-1", preview: { changes: [terms("finance_charge_minor", 100000, 130000), terms("amount_financed_minor", 900000, 870000)] },
    intent: { proposed_by: "principal:usr-77", expires_at: "2031-05-04T12:00:00.000000Z", ops: [...feeOps, { op: "set_cure_credit", amount_minor: credit }] } };
  if (path === "/v1/loans/l1") return { loan_id: "l1", version, latest_evaluation_id: "eval-new", allowed_actions: ["DECIDE_PROPOSAL"],
    snapshot: { disclosures: { cd: { revision: 2, source_artifact_id: "art-9", source_sha256: "ab".repeat(32) } } } };
  if (path.endsWith("/evaluations/eval-new") || path === "/v1/evaluations/eval-new") return { evaluation_id: "eval-new", status: "HELD", calc_receipt_id: "calc_5",
    amounts: { trid_cure_minor: 70000 }, findings: [{ rule_id: "TRID_CURE", status: "FAIL", blocking: true, intermediates: { zero_tolerance_minor: 45000, ten_percent_excess_minor: 25000 } }] };
  if (path === "/v1/loans/l1/tasks") return { items: [{ task_id: "t1", kind: "HAZARD_INSURANCE", submissions: [{ submission_id: "s1", state: "VALIDATED",
    fields: { coverage_amount_minor: 45000000, binder_status: "BOUND", open_exception: false } }] },
    { task_id: "t2", kind: "TITLE_FEE_REVISION", state: "INVITED", submissions: [] }] };
  return { items: [] };
};
globalThis.fetch = async (url) => {
  const body = answer(new URL(url, location.origin).pathname);
  return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
};
const core = await import("../../frontend/shared/ws/core.js");
const { viewApprovals } = await import("../../frontend/shared/ws/screens/approvals.js");

async function sheet(caseVersion, amount) {
  version = caseVersion;
  credit = amount;
  core.store.me = { role: "approver", principal_id: "usr-1" };
  core.setRoute("approvals");
  await viewApprovals();
  return byId("decision").innerHTML;
}

test("the credit sentence uses the case's figures and only appears when they support it", async () => {
  assert.match(await sheet(3, 70000), /The \$700\.00 credit covers \$450\.00 of increases in fees that may not rise and \$250\.00 over the ten-percent limit\. .* the disclosure had wrong by \$300\.00\./);
  assert.doesNotMatch(await sheet(3, 90000), /data-credit-note/);
  assert.doesNotMatch(await sheet(4, 70000), /data-credit-note/);
  feeOps = [{ op: "set_fee_amount", fee_key: "recording", amount_minor: 1 }]; // moves the required credit
  assert.doesNotMatch(await sheet(3, 70000), /data-credit-note/);
  feeOps = [];
});

test("internal ids sit in the technical receipt and the controls read plainly", async () => {
  const [main, receipt] = (await sheet(3, 70000)).split('<details class="tech">');
  for (const id of ["eval-old", "eval-new", "calc_5", "art-9", "ab".repeat(32), "usr-77", "hash-1", "decision endpoint"]) {
    assert.ok(!main.includes(id), `${id} in the reading flow`);
    assert.ok(receipt.includes(id), `${id} missing from the receipt`);
  }
  assert.match(main, />Total tolerance cure</);
  assert.doesNotMatch(main, /TRID_CURE/);
  assert.match(main, /evaluation is not the latest/);
  assert.match(main, /<dt>Decide by<\/dt><dd>May \d+, .*[AP]M (?:[A-Z]{2,5}|GMT[+-][\d:]+)<\/dd>/);
  assert.match(main, />Approve proposal<\/button>/);
  assert.match(main, />Reject proposal<\/button>/);
});

test("an outside party's amounts read as dollars, as they were typed", async () => {
  const html = await sheet(3, 70000);
  assert.match(html, /<dt>Coverage Amount<\/dt><dd>\$450,000\.00<\/dd>/);
  assert.match(html, /<dt>Open Exception<\/dt><dd>false<\/dd>/);
  assert.doesNotMatch(html, /45000000/);
});

test("the approver is told when an outside party has not answered yet", async () => {
  assert.match(await sheet(3, 70000), /2 counterparty requests on the case · 1 validated submission\. <b>1 request still waiting for an answer\.<\/b>/);
});
