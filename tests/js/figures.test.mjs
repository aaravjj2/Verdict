// Unit tests for the check of the amounts in the agent's answers.
// Run: node --test tests/js/figures.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { checkFigures, figuresIn, figureText, rememberFigures } from "../../frontend/agent/figures.js";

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
