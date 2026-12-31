// Unit tests for the guided check's plain-English answer builders.
// Run: node --test tests/js/guided.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { buildAnswer, buildSummary, formatUsd, initGuidedCheck } from "../../frontend/agent/guided.js";
import { READ_CAPABILITIES, SiteActions } from "../../frontend/agent/site-actions.js";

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

test("the guided summary reports the remaining credit and keeps the finance charge separate", () => {
  const results = {
    get_case_status: { readiness: "HELD" },
    explain_tolerance_findings: {
      evaluation_id: "e",
      amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 25000, finance_charge_understatement_minor: 49500 },
    },
    list_outstanding_evidence_requirements: { outstanding: [{ kind: "INSURANCE_BINDER" }, { kind: "TITLE_FEE_REVISION" }] },
    get_review_authorization_status: { human_authorization_required: true, pending_approval_count: 1 },
  };
  const summary = buildSummary("SYN-DEMO-0002", results);
  assert.match(summary.lead, /SYN-DEMO-0002 · On hold/);
  assert.equal(summary.metrics[0].value, "$250.00");
  assert.match(summary.metrics[1].value, /proof of hazard insurance.*title fee revision/i);
  assert.match(summary.metrics[2].value, /required.*1 proposal pending/i);
  assert.match(summary.note, /separate.*finance charge.*\$495\.00/i);
  assert.doesNotMatch(allText(summary), /\$615\.00|\$745\.00/);
});

test("a paid credit, missing data and no evaluation give different summaries", () => {
  const results = {
    get_case_status: { readiness: "REVIEW_READY" },
    list_outstanding_evidence_requirements: { outstanding: [] },
    get_review_authorization_status: { human_authorization_required: true, pending_approval_count: 0 },
    explain_tolerance_findings: { evaluation_id: "e", amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 0 } },
  };
  const summary = buildSummary("SYN-X-0001", results);
  assert.match(summary.lead, /Ready for independent confirmation/);
  assert.equal(summary.metrics[0].value, "$0.00");
  assert.match(summary.metrics[1].value, /none/i);
  assert.match(summary.metrics[2].value, /required.*no proposals pending/i);
  assert.equal(summary.note, "");
  for (const shortfall of [null, undefined, -5, 1.5, "0"]) {
    results.explain_tolerance_findings.amounts.trid_cure_shortfall_minor = shortfall;
    assert.doesNotMatch(allText(buildSummary("SYN-X-0001", results)), /\$/);
  }
  results.explain_tolerance_findings = { evaluation_id: null, amounts: null };
  assert.match(buildSummary("SYN-X-0001", results).metrics[0].value, /no evaluation/i);
  assert.doesNotMatch(allText(buildSummary("SYN-X-0001", {})), /\$|none|no proposals/i);
});

test("a task and a finding for the same document count once in the summary", () => {
  const summary = buildSummary("SYN-X-0001", {
    list_outstanding_evidence_requirements: {
      outstanding: [{ kind: "INSURANCE_BINDER", source: "task" }, { kind: "INSURANCE_BINDER", source: "finding" }],
    },
    get_review_authorization_status: { human_authorization_required: true, pending_approval_count: 2 },
  });
  assert.equal(summary.metrics[1].value, "proof of hazard insurance");
  assert.match(summary.metrics[2].value, /2 proposals pending/);
});

test("a superseded evaluation cannot supply the current credit or finance charge", () => {
  const stale = { evaluation_id: "old", evaluation_is_current: false,
    amounts: { trid_cure_minor: 1000, trid_cure_shortfall_minor: 1000, finance_charge_understatement_minor: 200 } };
  assert.doesNotMatch(allText(buildSummary("SYN-X-0001", { explain_tolerance_findings: stale })), /\$/);
  assert.doesNotMatch(allText(buildAnswer("explain_tolerance_findings", stale)), /\$/);
});

test("guided rows disclose each request only with its answer and clear the summary on change or failure", async (t) => {
  const node = (tag) => ({
    tag, children: [], dataset: {},
    append(...nodes) { this.children.push(...nodes); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(event, fn) { this[event] = fn; },
    setAttribute() {}, removeAttribute() {},
    querySelector(selector) {
      for (const child of this.children) {
        if (selector === "." + child.className) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
    },
  });
  const [select, run, status, list, summary] = ["select", "button", "p", "ol", "div"].map(node);
  const ui = { "#guided-case": select, "#guided-run": run, "#guided-status": status, "#guided-steps": list, "#guided-summary": summary };
  const previous = globalThis.document;
  t.after(() => { globalThis.document = previous; });
  globalThis.document = { querySelector: (selector) => ui[selector], createElement: node };
  const case_ref = "SYN-DEMO-0001";
  const request = t.mock.method(SiteActions, "request", async (path) => {
    if (path === "/v1/public/cases") return { items: [{ case_ref }] };
    return { case_ref, capability: path.split("/").at(-1), data: { readiness: "HELD" } };
  });
  await initGuidedCheck();
  assert.equal(list.children.length, 6);
  assert.ok(!list.querySelector(".guided-call"));
  await run.click();
  assert.match(summary.children[0].textContent, /On hold/);
  for (const [i, cap] of READ_CAPABILITIES.entries()) {
    const step = list.children[i];
    assert.equal(step.dataset.state, "done");
    const details = step.querySelector(".guided-raw");
    assert.equal(details.tag, "details");
    assert.equal(details.querySelector(".guided-call").textContent, `GET /v1/public/cases/${case_ref}/${cap}`);
  }
  request.mock.mockImplementationOnce(async () => ({ case_ref: "other", capability: READ_CAPABILITIES[0], data: {} }));
  await run.click();
  assert.equal(status.dataset.state, "error");
  assert.equal(summary.children.length, 0);
  assert.ok(!list.querySelector(".guided-call"));
  const inFlight = run.click();
  select.value = "SYN-X-0002";
  select.change();
  await inFlight;
  assert.equal(summary.children.length, 0);
  assert.ok(list.children.every((step) => step.dataset.state === "pending"));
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
  assert.match(text, /On hold/);
  assert.doesNotMatch(text, /HELD/);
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
  assert.match(text, /fees that may not rise — failed/);
  assert.match(text, /proof of hazard insurance — could not be confirmed/);
  assert.doesNotMatch(text, /TRID_|HAZARD_|debt-to-income/);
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
  assert.match(brokenText, /an entry does not match its recorded hash/);
  assert.doesNotMatch(brokenText, /EVENT_HASH_MISMATCH/);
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
  assert.match(mixedText, /debt-to-income sensitivity — failed/);
  assert.match(mixedText, /proof of hazard insurance/);
  assert.match(mixedText, /fees limited to a 10% rise — could not be confirmed/);
  assert.doesNotMatch(mixedText, /fees that may not rise|TRID_|HAZARD_|DTI_/);
  const unnamed = buildAnswer("list_evidence_findings", { evaluation_id: "e", findings: [{ rule_id: "NEW_RULE", status: "FAIL", blocking: true }] });
  assert.match(allText(unnamed), /NEW_RULE — failed/);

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
  assert.match(uncoveredText, /debt-to-income sensitivity/);
  assert.doesNotMatch(uncoveredText, /recorded credit covers/i);

  const clean = buildAnswer("list_evidence_findings", {
    evaluation_id: "ev-6",
    findings: [{ rule_id: "APR_REGULAR", status: "PASS", blocking: false }],
  });
  assert.equal(clean.note, "No blocking findings.");
});
