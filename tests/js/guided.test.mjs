// Unit tests for the guided check's plain-English answer builders.
// Run: node --test tests/js/guided.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { buildAnswer, formatUsd } from "../../frontend/agent/guided.js";

function allText(answer) {
  return [
    answer.lead,
    answer.note,
    ...answer.metrics.flatMap((m) => [m.label, m.value]),
    ...answer.items,
  ].filter(Boolean).join(" ");
}

test("formatUsd formats integer cents cleanly", () => {
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(61500), "$615.00");
  assert.equal(formatUsd(123456), "$1,234.56");
  assert.equal(formatUsd(-505), "-$5.05");
  assert.equal(formatUsd(null), null);
});

test("get_case_status reports readiness, version and blocking count without raw summaries", () => {
  const ans = buildAnswer("get_case_status", {
    readiness: "HELD",
    version: 2,
    blocking_reasons: [
      { code: "TRID", rule_id: "TRID_ZERO", message: "49500 minor units" },
      { code: "TRID", rule_id: "TRID_TEN", message: "12000 minor units" },
    ],
    release_allowed: false,
  });
  const text = allText(ans);
  assert.match(text, /HELD/);
  assert.match(text, /v2|version 2/i);
  assert.match(text, /2 blocking reasons/i);
  assert.doesNotMatch(text, /minor units/i);
});

test("list_evidence_findings counts fail/unknown out of checked and lists blocking rules plainly", () => {
  const ans = buildAnswer("list_evidence_findings", {
    evaluation_id: "ev-1",
    findings: [
      { rule_id: "TRID_ZERO", status: "FAIL", blocking: true, summary: "49500 minor units" },
      { rule_id: "HAZARD_INSURANCE", status: "UNKNOWN", blocking: true, summary: "missing" },
      { rule_id: "DTI_SENSITIVITY", status: "FAIL", blocking: false, summary: "review only" },
      { rule_id: "APR_REGULAR", status: "PASS", blocking: false, summary: "ok" },
    ],
  });
  const text = allText(ans);
  assert.match(text, /3 of 4 checks failed or are unknown/i);
  assert.match(text, /2 failed, 1 unknown/i);
  assert.match(text, /TRID_ZERO/);
  assert.match(text, /fees that may not rise/i);
  assert.match(text, /HAZARD_INSURANCE/);
  assert.match(text, /hazard insurance/i);
  assert.doesNotMatch(text, /DTI_SENSITIVITY/);
  assert.doesNotMatch(text, /minor units/i);

  const empty = buildAnswer("list_evidence_findings", { evaluation_id: null, findings: [] });
  assert.match(allText(empty), /No evaluation is recorded for this case yet/i);
});

test("list_outstanding_evidence_requirements maps known and unknown kinds, and handles none", () => {
  const ans = buildAnswer("list_outstanding_evidence_requirements", {
    outstanding: [
      { source: "task", kind: "INSURANCE_BINDER" },
      { source: "finding", kind: "TITLE_FEE_REVISION" },
      { source: "task", kind: "FLOOD_CERT" },
    ],
  });
  const text = allText(ans);
  assert.match(text, /proof of hazard insurance/i);
  assert.match(text, /title fee revision/i);
  assert.match(text, /flood cert/i);

  const none = buildAnswer("list_outstanding_evidence_requirements", { outstanding: [] });
  assert.match(allText(none), /Nothing is outstanding/i);
});

test("explain_tolerance_findings keeps cure and finance-charge understatement separate and handles null eval", () => {
  const ans = buildAnswer("explain_tolerance_findings", {
    evaluation_id: "ev-42",
    amounts: { trid_cure_minor: 61500, finance_charge_understatement_minor: 49500 },
    findings: [
      { rule_id: "TRID_ZERO", amount_minor: 49500, summary: "49500 minor units" },
      { rule_id: "TRID_TEN", amount_minor: 12000, summary: "12000 minor units" },
    ],
  });
  const text = allText(ans);
  assert.match(text, /\$615\.00/);
  assert.match(text, /\$495\.00/);
  assert.match(text, /\$120\.00/);
  assert.match(text, /separate/i);
  assert.doesNotMatch(text, /\$1,110\.00/);
  assert.doesNotMatch(text, /minor units/i);

  const missing = buildAnswer("explain_tolerance_findings", {
    evaluation_id: null,
    amounts: null,
    findings: [],
  });
  assert.equal(missing.lead, "No evaluation is recorded for this case yet.");
  assert.doesNotMatch(allText(missing), /\$/);
});

test("get_audit_summary reports valid count or broken reason and mentions tamper evidence", () => {
  const ok = buildAnswer("get_audit_summary", { valid: true, checked: 9, reason: null });
  const okText = allText(ok);
  assert.match(okText, /valid/i);
  assert.match(okText, /9/);
  assert.match(okText, /tamper evidence/i);

  const broken = buildAnswer("get_audit_summary", { valid: false, checked: 3, reason: "EVENT_HASH_MISMATCH" });
  const brokenText = allText(broken);
  assert.match(brokenText, /broken/i);
  assert.match(brokenText, /EVENT_HASH_MISMATCH/);
  assert.match(brokenText, /tamper evidence/i);
});

test("get_review_authorization_status reports pending count and human decision requirement", () => {
  const ans = buildAnswer("get_review_authorization_status", {
    pending_approval_count: 1,
    decided_count: 2,
  });
  const text = allText(ans);
  assert.match(text, /1 proposal is pending review/i);
  assert.match(text, /separate human must decide/i);
  assert.match(text, /2/);
});

test("the credit wording follows the recorded state, not just the amount", () => {
  const lead = (amounts) => buildAnswer("explain_tolerance_findings", { evaluation_id: "e", amounts, findings: [] }).lead;
  assert.match(lead({ trid_cure_minor: 61500, trid_cure_shortfall_minor: 61500 }), /must credit the borrower \$615\.00/);
  assert.match(lead({ trid_cure_minor: 61500, trid_cure_shortfall_minor: 0 }), /\$615\.00 credit to the borrower is recorded/);
  assert.match(lead({ trid_cure_minor: 0, trid_cure_shortfall_minor: 0 }), /owes the borrower no fee credit/);
});

test("explain_tolerance_findings reports the shortfall and total when part of the credit is recorded", () => {
  const ans = buildAnswer("explain_tolerance_findings", {
    evaluation_id: "e",
    amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 25000 },
    findings: [],
  });
  const primary = ans.metrics[0];
  assert.equal(primary.value, "$250.00");
  assert.match(primary.label, /still owed to borrower/i);
  assert.match(ans.lead, /\$250\.00/);
  assert.match(ans.lead, /\$615\.00/);
  assert.doesNotMatch(ans.lead, /must credit the borrower \$615\.00/);

  // A missing or non-integer shortfall must not invent a partial amount.
  for (const shortfall of [undefined, null, "25000", 25000.5, -1, 61500]) {
    const other = buildAnswer("explain_tolerance_findings", {
      evaluation_id: "e",
      amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: shortfall },
      findings: [],
    });
    assert.equal(other.metrics[0].value, "$615.00");
  }
});

test("after an approved correction nothing zero is described as a problem", () => {
  const ans = buildAnswer("explain_tolerance_findings", {
    evaluation_id: "e",
    amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 0, finance_charge_understatement_minor: 0 },
    findings: [{ rule_id: "TRID_ZERO", amount_minor: 49500 }, { rule_id: "TRID_TEN", amount_minor: 0 }],
  });
  const all = [ans.lead, ans.note, ...ans.metrics.flatMap((m) => [m.label, m.value])].join("\n");
  assert.doesNotMatch(all, /\$0\.00/);
  assert.doesNotMatch(all, /too low by|owed/);
  assert.match(all, /\$615\.00/);
  assert.match(ans.note, /finance charge is not too low/);
});

test("list_evidence_findings explains non-blocking TRID failures as credit-covered and names uncovered ones", () => {
  const allCovered = buildAnswer("list_evidence_findings", {
    evaluation_id: "ev-2",
    findings: [
      { rule_id: "TRID_ZERO", status: "FAIL", blocking: false },
      { rule_id: "TRID_TEN", status: "FAIL", blocking: false },
      { rule_id: "APR_REGULAR", status: "PASS", blocking: false },
    ],
  });
  const coveredText = allText(allCovered);
  assert.match(coveredText, /2 of 3 checks failed or are unknown/i);
  assert.match(coveredText, /recorded credit covers them/i);
  assert.match(coveredText, /Nothing holds the case/i);
  assert.doesNotMatch(coveredText, /No blocking findings/i);
  assert.deepEqual(allCovered.items, []);

  const oneCovered = buildAnswer("list_evidence_findings", {
    evaluation_id: "ev-3",
    findings: [
      { rule_id: "TRID_ZERO", status: "FAIL", blocking: false },
    ],
  });
  assert.match(allText(oneCovered), /recorded credit covers it/i);
  assert.match(allText(oneCovered), /Nothing holds the case/i);

  const mixed = buildAnswer("list_evidence_findings", {
    evaluation_id: "ev-4",
    findings: [
      { rule_id: "TRID_ZERO", status: "FAIL", blocking: false },
      { rule_id: "DTI_SENSITIVITY", status: "FAIL", blocking: false },
      { rule_id: "HAZARD_INSURANCE", status: "UNKNOWN", blocking: false },
      { rule_id: "TRID_TEN", status: "UNKNOWN", blocking: false },
    ],
  });
  const mixedText = allText(mixed);
  assert.match(mixedText, /recorded credit covers 1 of them/i);
  assert.match(mixedText, /Nothing holds the case/i);
  assert.match(mixedText, /Not covered by the credit/i);
  assert.match(mixedText, /DTI_SENSITIVITY/);
  assert.match(mixedText, /HAZARD_INSURANCE/);
  assert.match(mixedText, /TRID_TEN/);
  assert.doesNotMatch(mixedText, /TRID_ZERO/);

  const uncoveredOnly = buildAnswer("list_evidence_findings", {
    evaluation_id: "ev-5",
    findings: [
      { rule_id: "DTI_SENSITIVITY", status: "FAIL", blocking: false },
      { rule_id: "APR_REGULAR", status: "PASS", blocking: false },
    ],
  });
  const uncoveredText = allText(uncoveredOnly);
  assert.match(uncoveredText, /Nothing holds the case/i);
  assert.match(uncoveredText, /Not covered by the credit/i);
  assert.match(uncoveredText, /DTI_SENSITIVITY/);
  assert.doesNotMatch(uncoveredText, /recorded credit covers/i);

  const clean = buildAnswer("list_evidence_findings", {
    evaluation_id: "ev-6",
    findings: [{ rule_id: "APR_REGULAR", status: "PASS", blocking: false }],
  });
  assert.equal(clean.note, "No blocking findings.");
});
