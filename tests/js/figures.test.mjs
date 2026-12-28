// Unit tests for the check of the amounts in the agent's answers.
// Run: node --test tests/js/figures.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import {
  checkFigures,
  claimsDecision,
  figuresIn,
  figureText,
  hasApprovedDecision,
  rememberFigures,
} from "../../frontend/agent/figures.js";

const READ = {
  case_ref: "SYN-DEMO-0001",
  data: {
    amounts: { trid_cure_minor: 61500, finance_charge_understatement_minor: 49500 },
    apr: { computed_pct: "7.1288", original_pct: "7.1163" },
    computed: { finance_charge_minor: 56318128 },
    findings: [
      { rule_id: "TRID_TEN", amount_minor: 12000, summary: "10% aggregate: actual 298000 vs cap 286000 minor units" },
      { rule_id: "TRID_CURE", amount_minor: 61500, summary: "Required tolerance cure 61500; recorded credit 0; shortfall 61500" },
      { rule_id: "APR_REGULAR", amount_minor: null, summary: "Disclosed 7.1163% vs computed 7.1288% (|Δ| 0.0124643 pp; tolerance 0.125 pp)" },
    ],
  },
};
const ledger = new Map();
rememberFigures(ledger, READ);
const where = (answer) => Object.fromEntries(checkFigures(answer, ledger).found);

test("the ways to write an amount give one figure", () => {
  for (const text of ["$1,110.00", "$1110", "US$1,110", "USD 1110", "1,110 dollars", "111000 cents", "111,000 minor units", "1,110.00", "$1.11k", "trid_cure_minor: 111000"]) {
    assert.deepEqual(figuresIn(text), ["usd:111000"], text);
  }
  assert.deepEqual(figuresIn("It is 7.1288 percent, or 7.1288%"), ["pct:7.1288"]);
  assert.equal(figureText("usd:111000"), "$1,110.00");
});

test("case numbers, dates, counts and whole percentages are not figures", () => {
  assert.deepEqual(figuresIn("SYN-DEMO-0001 closes on 2026-08-15 in 2 steps, with a 10% limit"), []);
});

test("an added-up amount is missing, and its true parts are found", () => {
  const { found, missing } = checkFigures("In total $1,110.00: $615.00 and $495.00", ledger);
  assert.deepEqual(missing, ["usd:111000"]);
  assert.deepEqual(found.map(([figure]) => figure), ["usd:61500", "usd:49500"]);
});

test("a figure is named by its field, or else by the check that mentions it", () => {
  assert.equal(where("7.1288%")["pct:7.1288"], "computed APR in SYN-DEMO-0001");
  assert.equal(where("7.1163%")["pct:7.1163"], "disclosed APR in SYN-DEMO-0001");
  assert.equal(where("$2,980.00")["usd:298000"], "part of a check in SYN-DEMO-0001 (fees limited to a 10% rise)");
});

test("zero and honest rounding pass; wrong rounding does not", () => {
  assert.deepEqual(checkFigures("$0, 7.13% and $563,181", ledger).missing, []);
  assert.match(where("7.13%")["pct:7.13"], /^rounded from 7\.1288%, computed APR/);
  assert.deepEqual(checkFigures("7.14% and $563,182", ledger).missing, ["usd:56318200", "pct:7.14"]);
});

test("the visitor's own amount is marked as theirs, and one case's figures keep that case's name", () => {
  assert.deepEqual(checkFigures("No, not $900.00", ledger, "Is it $900?").asked, ["usd:90000"]);
  const both = new Map(ledger);
  rememberFigures(both, { case_ref: "SYN-DEMO-0002", data: { terms: { payment_minor: 266121 } } });
  assert.equal(checkFigures("$2,661.21", both).found[0][1], "monthly payment in SYN-DEMO-0002");
});

test("odd results do not throw, because the agent's tool call waits for this", () => {
  for (const value of [null, undefined, "text", { data: null }, { data: [null, 3, { amount_minor: "x", summary: null, rule_id: "R" }] }]) {
    rememberFigures(new Map(), value);
  }
});

test("trailing USD, negative USD, foreign currencies, whole percentages and per cent are caught", () => {
  assert.deepEqual(figuresIn("9,999 USD"), ["usd:999900"]);
  assert.deepEqual(figuresIn("9999 USD"), ["usd:999900"]);
  assert.deepEqual(figuresIn("$9,999 USD"), ["usd:999900"]);
  assert.deepEqual(figuresIn("-9,999 USD"), ["usd:999900"]);

  for (const text of ["$-615", "-$615", "−$615", "credit (-$615)", "USD -615"]) {
    assert.deepEqual(figuresIn(text), ["usd:61500"], text);
  }
  assert.equal(figureText("usd:61500"), "$615.00");
  assert.equal(checkFigures("-$615", ledger).found.length, 1); // the sign is wording, the amount is in the record
  assert.deepEqual(checkFigures("$1,000-$615", ledger).missing, ["usd:100000"]);
  assert.deepEqual(checkFigures("$1,000-$615", ledger).found.map(([figure]) => figure), ["usd:61500"]);
  assert.deepEqual(checkFigures("$1,000 - $615", ledger).missing, ["usd:100000"]);
  assert.deepEqual(checkFigures("$1,000 - $615", ledger).found.map(([figure]) => figure), ["usd:61500"]);

  assert.deepEqual(figuresIn("€9999"), ["eur:999900"]);
  assert.deepEqual(figuresIn("€9,999"), ["eur:999900"]);
  assert.deepEqual(figuresIn("€9,999.50"), ["eur:999950"]);
  assert.deepEqual(figuresIn("£500"), ["gbp:50000"]);
  assert.deepEqual(figuresIn("9,999 EUR"), ["eur:999900"]);
  assert.deepEqual(figuresIn("GBP 500"), ["gbp:50000"]);
  assert.deepEqual(figuresIn("€9,999 EUR"), ["eur:999900"]);
  assert.equal(figureText("eur:999900"), "€9,999");
  assert.equal(figureText("eur:999950"), "€9,999.50");
  assert.equal(figureText("gbp:50000"), "£500");

  const foreignLedger = new Map(ledger);
  foreignLedger.set("eur:999900", new Map());
  assert.deepEqual(checkFigures("€9,999", foreignLedger, "Is it €9,999?").missing, ["eur:999900"]);
  assert.deepEqual(checkFigures("£500", ledger, "Is it £500?").asked, []);
  assert.deepEqual(checkFigures("£500", ledger, "Is it £500?").missing, ["gbp:50000"]);

  assert.deepEqual(figuresIn("9%"), ["pct:9"]);
  assert.deepEqual(figuresIn("12 percent"), ["pct:12"]);
  assert.deepEqual(figuresIn("12 per cent"), ["pct:12"]);
  assert.deepEqual(figuresIn("10.0%"), ["pct:10"]);
  assert.deepEqual(checkFigures("9%", ledger).missing, ["pct:9"]);
});

test("plain two-decimal numbers, bucks, and other ISO currency codes are caught", () => {
  assert.deepEqual(figuresIn("you are owed 999.00"), ["usd:99900"]);
  assert.deepEqual(figuresIn("You are owed 999.00."), ["usd:99900"]);
  assert.deepEqual(figuresIn("12345.67"), ["usd:1234567"]);
  assert.deepEqual(figuresIn("999 bucks"), ["usd:99900"]);
  assert.deepEqual(figuresIn("1,250.50 buck"), ["usd:125050"]);
  assert.deepEqual(figuresIn("CHF 999.00"), ["chf:99900"]);
  assert.deepEqual(figuresIn("999 CHF"), ["chf:99900"]);
  assert.deepEqual(figuresIn("CAD 500"), ["cad:50000"]);
  assert.deepEqual(figuresIn("250.25 JPY"), ["jpy:25025"]);
  assert.equal(figureText("chf:99900"), "CHF 999");
  assert.equal(figureText("chf:99950"), "CHF 999.50");

  const chfLedger = new Map(ledger);
  chfLedger.set("chf:99900", new Map());
  assert.deepEqual(checkFigures("CHF 999.00", chfLedger, "Is it CHF 999.00?").missing, ["chf:99900"]);
  assert.deepEqual(checkFigures("CHF 999.00", chfLedger, "Is it CHF 999.00?").asked, []);

  for (const nonFigure of ["v1.02", "v1.23.4", "2026.08.15", "1.234", "1.2.34", "0.125"]) {
    assert.deepEqual(figuresIn(nonFigure), [], nonFigure);
  }
  assert.deepEqual(figuresIn("6.50%"), ["pct:6.5"]);
  assert.deepEqual(figuresIn("6.50 pp"), ["pct:6.5"]);
  assert.deepEqual(figuresIn("The rate moved from 6.50 to 6.87%"), ["pct:6.87"]);
  assert.deepEqual(figuresIn("owed 1,250.00 now"), ["usd:125000"]);
});

test("ordinary 10%, 100% and non-figures are ignored", () => {
  for (const text of ["10%", "10 percent", "10 per cent", "100%", "100 percent", "100 per cent", "100% sure"]) {
    assert.deepEqual(figuresIn(text), [], text);
    assert.deepEqual(checkFigures(text, new Map(), text), { found: [], asked: [], missing: [] }, text);
  }
  assert.deepEqual(figuresIn("2026-08-15 14:30 SYN-DEMO-0001 30 days 360 months v1.0.2"), []);
});

test("claimsDecision flags unbacked approval and release claims, not denials or conditions", () => {
  for (const sentence of [
    "The closing is approved.",
    "The proposal has been approved.",
    "Funds have been released.",
    "Funds were disbursed.",
    "The case is cleared to close.",
    "The file is held. It is clear to close.",
    "Release the funds.",
  ]) {
    assert.equal(claimsDecision(sentence), true, sentence);
  }

  for (const sentence of [
    "The closing is not approved.",
    "The loan cannot be released.",
    "Wait until it is approved.",
    "The correction has to be approved by a person.",
    "The proposal is waiting to be approved.",
    "If approved, the version increments.",
    "Who approved it?",
    "The loan isn't approved.",
    "The funds won't be released.",
    "The loan must be approved first.",
    "The correction should be approved by an approver.",
    "The case is pending approval.",
  ]) {
    assert.equal(claimsDecision(sentence), false, sentence);
  }

  assert.equal(claimsDecision("The closing is approved.", true), false);
  assert.equal(claimsDecision("The correction has been approved.", true), false);
  assert.equal(claimsDecision("Funds have been released.", true), true);
  assert.equal(claimsDecision("Funds were disbursed.", true), true);
  assert.equal(claimsDecision("The case is cleared to close.", true), true);
  assert.equal(claimsDecision("The proposal is approved and funds are released.", true), true);
});

test("hasApprovedDecision detects only exact approved proposals or decisions", () => {
  assert.equal(hasApprovedDecision({ data: { proposals: [{ proposal_id: "p1", status: "APPROVED", decision: null }] } }), true);
  assert.equal(hasApprovedDecision({ data: { proposals: [{ proposal_id: "p1", status: "APPROVED", decision: { disposition: "APPROVE" } }] } }), true);
  assert.equal(hasApprovedDecision({ data: { proposals: [{ proposal_id: "p1", status: "PENDING_REVIEW", decision: { disposition: "APPROVE" } }] } }), true);
  assert.equal(hasApprovedDecision({ data: { disposition: "APPROVE" } }), true);

  for (const value of [
    null,
    undefined,
    "text",
    42,
    { data: null },
    { data: [null, 3] },
    { data: { proposals: [{ proposal_id: "p1", status: "PENDING_REVIEW", decision: null }] } },
    { data: { proposals: [{ proposal_id: "p1", status: "REJECTED", decision: { disposition: "REJECT" } }] } },
    { data: { proposals: [{ proposal_id: "p1", status: "APPROVED_FOR_SYNTHETIC_DEMO" }] } },
    { data: { status: "APPROVED" } },
  ]) {
    assert.equal(hasApprovedDecision(value), false, JSON.stringify(value));
  }
});

test("flat bill-check results are remembered so computed refunds and 10% limits are not flagged as missing", () => {
  const bill = {
    answer: "Possible refund of $150.00.",
    owed: "$150.00",
    owed_minor: 15000,
    over_limits_minor: 15000,
    reasons: ["Appraisal went from $500.00 to $650.00, $150.00 above the no-increase limit."],
    no_increase_allowed: [{ name: "Appraisal", estimate: "$500.00", final: "$650.00", over: "$150.00", over_minor: 15000 }],
    ten_percent_group: {
      fees: ["Recording fee"],
      estimate_total: "$1,000.00",
      final_total: "$1,050.00",
      limit: "$1,100.00",
      over: "$0.00",
      over_minor: 0,
      left_out_not_charged: [],
    },
    lender_credit_shortfall_minor: 0,
    stored: false,
    legal_advice: false,
  };
  const billLedger = new Map();
  rememberFigures(billLedger, bill);

  const check = checkFigures(
    "Possible refund of $150.00. Your 10% group total of $1,050.00 is under the $1,100.00 limit, not $999.00.",
    billLedger,
    "My appraisal went from $500 to $650 and my recording fee went from $1,000 to $1,050.",
  );
  assert.deepEqual(check.missing, ["usd:99900"]);
  assert.deepEqual(check.found.map(([figure]) => figure), ["usd:15000", "usd:105000", "usd:110000"]);
  assert.equal(check.found.find(([figure]) => figure === "usd:110000")[1], "limit in Verdict");

  // Case-wrapped results with explicit data: null must still record nothing.
  const emptyLedger = new Map();
  rememberFigures(emptyLedger, { data: null, owed_minor: 15000 });
  assert.equal(emptyLedger.size, 0);
});
