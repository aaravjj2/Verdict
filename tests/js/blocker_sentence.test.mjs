import assert from "node:assert/strict";
import test from "node:test";

// Screen modules read document at import time in the browser; the existing JS
// suite stubs the same surface before importing.
globalThis.document = { addEventListener() {}, querySelector: () => null, documentElement: { dataset: {} } };
const { frame } = await import("../../frontend/shared/ws/screens/investigation-frame.js");

const finding = (rule_id, title, amount = null) => ({
  finding_id: `f-${rule_id}`,
  rule_id,
  status: "FAIL",
  blocking: true,
  title,
  amount_minor: amount,
  applicability: { reason: "applies" },
  intermediates: { lines: [] },
});

const loan = (workflow = {}) => ({
  loan_id: "loan-1",
  external_ref: "SYN-1",
  version: 3,
  readiness: "HELD",
  release_allowed: false,
  closing_date: "2026-12-15",
  product_type: "FIXED_RATE",
  workflow: { stage: "examine", next_action_for_role: "REQUEST_EVIDENCE", actionable_by_me: true, ...workflow },
  snapshot: {},
});

const data = (blocking, amounts = {}, tasks = []) => ({
  loan: loan(),
  evaluation: { evaluation_id: "ev-1", loan_version: 3, amounts, findings: blocking },
  findings: blocking,
  tasks,
  proposals: [],
  audit: [],
});

const sentence = (html) => {
  const m = html.match(/<p class="ops-why">([\s\S]*?)<\/p>/);
  return m ? m[1].replace(/&#39;/g, "'").replace(/&amp;/g, "&").trim() : null;
};
const occurrences = (s, needle) => s.split(needle).length - 1;

test("blocker sentence does not claim a count it fails to enumerate", () => {
  // Four blockers, only two of which the sentence knows how to name.
  const blocking = [
    finding("TRID_CURE", "Total tolerance cure", 61500),
    finding("FINANCE_CHARGE", "Finance charge", 49500),
    finding("APR_REGULAR", "APR accuracy"),
    finding("TRID_TEN", "Ten-percent cumulative tolerance"),
  ];
  const text = sentence(frame(data(blocking, { trid_cure_shortfall_minor: 61500, finance_charge_understatement_minor: 49500 }), "examine"));
  assert.ok(text, "the case header must carry a blocker sentence");
  assert.doesNotMatch(text, /\b4 blocking findings\b/, `count/list mismatch leaked: ${text}`);
  assert.match(text, /blocking finding/i, `must still name the blocker state: ${text}`);
});

test("blocker sentence names each cause once and keeps the two money figures apart", () => {
  const blocking = [
    finding("TRID_CURE", "Total tolerance cure", 61500),
    finding("FINANCE_CHARGE", "Finance charge", 49500),
  ];
  const text = sentence(frame(data(blocking, { trid_cure_shortfall_minor: 61500, finance_charge_understatement_minor: 49500 }), "examine"));
  assert.match(text, /\$615\.00/);
  assert.match(text, /\$495\.00/);
  // Summed cure+understatement would read $1,110.00; the two must stay separate.
  assert.doesNotMatch(text, /\$1,110\.00/);
  assert.equal(occurrences(text, "$615.00"), 1);
});

test("insurance is only named as a cause when a hazard finding actually blocks", () => {
  const withHazard = [finding("HAZARD_INSURANCE", "Hazard insurance")];
  const withoutHazard = [finding("APR_REGULAR", "APR accuracy")];
  const a = sentence(frame(data(withHazard), "examine"));
  const b = sentence(frame(data(withoutHazard), "examine"));
  assert.match(a, /insurance/i, `hazard blocker must be named: ${a}`);
  assert.doesNotMatch(b, /binder/i, `binder claimed without a hazard blocker: ${b}`);
});

test("a wrong amount financed is named as such, not as an understated finance charge", async () => {
  const wrong = { ...finding("FINANCE_CHARGE", "Finance charge", 4000),
    inputs: { threshold_minor: 10000, disclosed_amount_financed_minor: 0 }, intermediates: { amount_financed_minor: 40850000 } };
  const text = sentence(frame(data([wrong], { finance_charge_understatement_minor: 4000 }), "examine"));
  assert.match(text, /Amount financed is disclosed as \$0\.00; the loan's figures give \$408,500\.00/);
  assert.doesNotMatch(text, /understated/);
});

test("a check that could not be done never states a result", async () => {
  const { findingHeadline } = await import("../../frontend/shared/ws/core.js");
  for (const rule_id of ["TRID_ZERO", "TRID_TEN", "TRID_CURE", "APR_REGULAR", "FINANCE_CHARGE"]) {
    const text = findingHeadline({ rule_id, status: "UNKNOWN", intermediates: {}, inputs: {} }, loan());
    assert.match(text, /could not be checked: information is missing$/);
  }
});
