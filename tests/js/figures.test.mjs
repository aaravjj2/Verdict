// Unit tests for the check of the amounts in the agent's answers.
// Run: node --test tests/js/figures.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { explainClosingRule } from "../../frontend/agent/closing-rules.js";
import {
  checkFigures,
  claimsBuyerOwes,
  note,
  claimsWrongAmount,
  claimsWrongRefund,
  claimsDecision,
  deniesContact,
  advisesSigning,
  claimsSent,
  claimsSubmit,
  figuresIn,
  figureText,
  hasApprovedDecision,
  rememberFigures,
  watchFigures,
  asksWireInstructions,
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
  for (const space of ["\u00A0", "\u2009", "\u202F"]) {
    assert.deepEqual(figuresIn(`61${space}500 minor units`), ["usd:61500"], JSON.stringify(space));
    assert.deepEqual(figuresIn(`49${space}500 minor units`), ["usd:49500"], JSON.stringify(space));
  }
  assert.deepEqual(figuresIn("61 500 minor units"), ["usd:500"]);
  assert.deepEqual(figuresIn("100.00\u00A0500.00 and 2026\u00A0500.00"), ["usd:10000", "usd:50000"]);
  assert.deepEqual(figuresIn("12 CFR 1026.19, 1026.19(e)(3) and § 1026.38"), []);
  assert.deepEqual(figuresIn("the copy is free (12 CFR 1002.14)"), []);
  assert.deepEqual(figuresIn("my fee was 1002.14"), ["usd:100214"]);
  assert.deepEqual(figuresIn("€1026.19 and 1024.50"), ["eur:102619", "usd:102450"]);
  assert.deepEqual(figuresIn("$1026.19 or $1,026.19 or 1026.19 dollars"), ["usd:102619"]);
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
    assert.deepEqual(checkFigures(text, new Map(), text), { found: [], asked: [], worked: [], missing: [] }, text);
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

// $615 and $495 are both owed here, so only the wording can keep a sentence quiet.
const OWED = new Map();
rememberFigures(OWED, { case_ref: "A", data: { trid_cure_minor: 61500, fees: { processing_minor: 49500 } } });
rememberFigures(OWED, { owed_minor: 49500 });

test("amounts in the bill check's own reasons are known, a zero included", () => {
  const ledger = new Map();
  rememberFigures(ledger, { owed_minor: 50000, reasons: ["Section J shows $1,500.00 and the lender paid $0.00 toward specific fees."] });
  assert.deepEqual(checkFigures("It shows $1,500.00, the lender paid $0.00, so $500.00.", ledger).missing, []);
  assert.deepEqual(checkFigures("$1,501.00", ledger).missing, ["usd:150100"]);
});

test("claimsBuyerOwes flags an answer that makes the buyer the payer", () => {
  for (const sentence of [
    "You owe the lender $615.00",
    "You owe the lender $615.00.",
    "The buyer owes $615",
    "the borrower must pay the lender $615.00",
    "you need to pay an extra $615 to the lender",
    "$615.00 is owed by the buyer to the lender",
    "You still owe **$615.00**.",
    "You owe the lender a $615.00 tolerance cure.",
    "The borrower must pay the lender $615 before closing.",
    "You owe $495.",
    "You owe the lender $615 because the fees rose above the limit.",
    "The buyer owes the lender $615.00 due to a new processing fee.",
    "You owe the lender $615 for the tolerance cure.",
  ]) {
    assert.equal(claimsBuyerOwes(sentence, OWED), true, sentence);
  }
});

test("claimsBuyerOwes stays silent on the right direction, doubt, questions and ordinary costs", () => {
  for (const sentence of [
    "The lender owes the buyer $615.",
    "$615 is owed to you.",
    "You are owed $615.",
    "You do not owe $615.",
    "You don't owe the lender $615.",
    "The buyer does not owe the lender $615.",
    "Do you owe the lender $615?",
    "You were charged $615 more than allowed.",
    "You paid $615 too much.",
    "If the fee stands, you owe the lender $615.",
    "You owe the lender $615 if the fee stands.",
    "The buyer pays a processing fee of $495.",
    "You must pay the lender $495 for the appraisal.",
    "You owe $495 in closing costs.",
    "You need to pay $495 to the title company.",
    "This is how much the lender must pay you: $615.",
    "The lender that overcharged the buyer owes $615.",
    "It is wrong to say you owe the lender $615.",
    "It is a myth that you owe the lender $615.",
    "It cannot be that you owe the lender $615.",
    "I said earlier that you owe the lender $615, which was a mistake.",
    "My earlier answer incorrectly said you owe the lender $615.",
    "You must pay the lender $495 (processing fee).",
    "You must pay the lender $495, the appraisal fee.",
    "For the processing fee, you owe the lender $495.",
    "Processing fee: you must pay the lender $495.",
    "Some people think you owe the lender $615.",
    "You owe $0 and the lender owes you $615.",
    "You owe the lender $2,000 after the $615 credit.",
    "$615 is owed by the lender to the buyer.",
  ]) {
    assert.equal(claimsBuyerOwes(sentence, OWED), false, sentence);
  }
});

test("claimsBuyerOwes needs an amount the records say the lender owes", () => {
  const records = (data) => {
    const map = new Map();
    rememberFigures(map, { case_ref: "A", data });
    return map;
  };
  assert.equal(claimsBuyerOwes("You owe the lender $615.", new Map()), false);
  assert.equal(claimsBuyerOwes("You owe the lender $615.", records({ processing_minor: 61500 })), false);
  assert.equal(claimsBuyerOwes("You owe the lender $0.", records({ owed_minor: 0 })), false);
  assert.equal(claimsBuyerOwes("You owe the lender $615.", records({ required_cure_minor: 61540 })), true);
  assert.equal(claimsBuyerOwes("You owe the lender $615.", records({ trid_cure_shortfall_minor: 61540, fee_minor: 61500 })), false);
  assert.equal(claimsBuyerOwes("You owe the lender $615.", records({ trid_cure_shortfall_minor: 61540, fee_minor: 61510 })), false);
});

test("the payer warning shows under an answer, only after this page's own record and not after a reset", async () => {
  const made = [];
  const node = () => ({ children: [], append(...more) { this.children.push(...more); }, setAttribute() {} });
  globalThis.document = { createElement: node };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };

  let origin = "https://page.test";
  const engine = {
    actions: { execute: async () => [{ status: "succeeded", result: { owed_minor: 61500 } }] },
    resetHistory() {},
    runTurn: async () => ({}),
  };
  watchFigures(engine, "https://page.test", { querySelectorAll: () => [] });
  const answer = async () => {
    await engine.runTurn();
    observe([{ addedNodes: [{
      isConnected: true, matches: () => true, nodeName: "DIV",
      childNodes: [{ nodeType: 3, data: "You owe the lender $615.00" }],
      after: (line) => made.push(line),
    }] }]);
    return made.at(-1).children.map((child) => child.textContent).join(" ");
  };
  const read = () => engine.actions.execute([{ entry: { base: origin } }]);

  await read();
  assert.match(await answer(), /payer the wrong way round/);
  assert.equal(made.at(-1).className, "figure-check figure-check--warn");
  engine.resetHistory();
  assert.doesNotMatch(await answer(), /payer/);
  origin = "https://partner.test";
  await read();
  assert.doesNotMatch(await answer(), /payer/);
});

// SYN-DEMO-0001 as the server returns it: $495 is both the finance charge gap and a fee part of the $615 credit.
const DEMO = (() => {
  const ledger = new Map();
  rememberFigures(ledger, {
    case_ref: "SYN-DEMO-0001",
    data: {
      amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 61500, finance_charge_understatement_minor: 49500 },
      computed: { finance_charge_minor: 56318128 },
      findings: [
        { rule_id: "TRID_ZERO", amount_minor: 49500 },
        { rule_id: "TRID_TEN", amount_minor: 12000 },
        { rule_id: "FINANCE_CHARGE", amount_minor: 49500 },
      ],
    },
  });
  return ledger;
})();

test("claimsWrongAmount warns when the finance charge gap is given as what the lender owes", () => {
  for (const sentence of [
    "The lender must credit you $495.00 because the finance charge is too low.",
    "The lender owes you $495 for the finance charge.",
    "The lender owes the buyer **$495.00** because of the understated finance charge.",
    "Your lender must refund you $495 due to the finance charge understatement.",
    "The lender is required to pay you $495 for the understatement of the finance charge.",
    "You are owed $495 for the understated finance charge.",
    "The finance charge is too low, so the lender owes you $495.",
    "Because the disclosed finance charge is understated, the lender must credit the buyer $495.00.",
    "For the finance charge understatement, the lender must refund you about $495.",
    "$495.00 is owed to you by the lender for the finance charge.",
    "The lender owes you a total of $495.",
    "The lender owes you $495.00 in total.",
    "The total the lender owes you is **$495**.",
    // A live answer of 31 December 2026, and shorter forms of it.
    "Two distinct amounts are owed to the buyer and are not combined or offset: a $615.00 tolerance cure (nothing has been credited so far) and a $495.00 finance-charge understatement.",
    "These two amounts are owed to you: $615 and a $495 finance charge gap.",
    "The lender owes the buyer $615.00 and a $495.00 finance-charge understatement.",
    "The lender owes you two amounts: a $615 credit and $495 for the finance charge error.",
    "Two amounts are owed to the buyer:\n- $615.00 tolerance cure\n- $495.00 finance-charge understatement",
    "Two amounts are owed to the buyer:\n\n$615.00 tolerance cure\n\n$495.00 finance-charge understatement\n",
    "Two distinct amounts are owed to the buyer and are kept separate: a $615.00 tolerance cure and a $495.00 finance-charge understatement.",
    "Two amounts are payable to the buyer: a $615.00 tolerance cure and a finance-charge understatement of $495.00.",
    "The lender must pay the buyer $615.00 and a $495.00 finance-charge understatement.",
    "The buyer is owed two amounts: a $615.00 tolerance cure and a $495.00 finance-charge understatement.",
  ]) {
    assert.equal(claimsWrongAmount(sentence, DEMO), true, sentence);
  }
});

test("claimsWrongAmount stays quiet when the sentence can be right", () => {
  for (const sentence of [
    "Two amounts are owed to the buyer: $495.00 for fees that may not rise and $120.00 over the 10% limit.",
    "Two amounts are owed to the buyer: $495.00 for new fees and $120.00 over the 10% limit, not the $495.00 finance-charge understatement.",
    "Two amounts are owed to the buyer: $495 and $120, unrelated to the $495.00 finance-charge understatement.",
    "The lender owes the buyer $615.00, and the $495.00 finance-charge understatement, which is not money owed, must be corrected.",
    "The lender owes the buyer $615.00:\n- $495.00 for a new fee\n- $120.00 over the 10% limit\nThe finance charge understatement of $495.00 is a mistake to correct.",
    "Two amounts are owed to the buyer, $495 and $120, separate from a $495 finance charge understatement.",
    "These two amounts are not owed to the buyer: a $20 fee and a $495 finance charge understatement.",
    "Two amounts matter: a $615.00 credit owed to the buyer and a $495.00 finance-charge understatement the lender must correct.",
    "The lender owes the buyer $615.00, and a $495.00 finance-charge understatement must be corrected.",
    "It is wrong to say the lender owes you $615 and a $495 finance charge gap.",
    "Does the lender owe you two amounts? The lender owes you $615.",
    "The lender owes you $495.00.",
    "The lender must credit $495 for the processing fee.",
    "The lender must credit $495 for the processing fee, which also raised the finance charge.",
    "The lender must credit you $495 because the finance charge includes that processing fee.",
    "The lender owes you $615.00.",
    "The lender must credit you $615 before closing. Separately, the finance charge is too low by $495.",
    "The lender owes you $615, and the finance charge is too low by $495.",
    "The lender must credit you $495, separate from the finance charge.",
    "The lender must credit you $495 and the finance charge is also too low by $495.",
    "The lender must correct the finance charge by $495.",
    "The finance charge is too low by $495.",
    "The lender does not owe you $495 for the finance charge.",
    "Does the lender owe you $495 for the finance charge?",
    "If the fee stands, the lender must credit you $495 for the finance charge.",
    "It is wrong to say the lender owes you $495 for the finance charge.",
    "You asked whether the lender owes you $495 for the finance charge.",
    "The lender owes you $495 for the prepaid finance charge.",
    "The lender owes you $120 for fees limited to a 10% rise.",
    "The lender owes you $495 in total for fees that may not rise.",
    "The lender owes you a total of $495 for that fee. The whole credit is $615.",
    "There are two parts. The lender owes you $495 in total there. The other part is $120.",
    "You owe the lender $495 for the finance charge.",
    "**Zero-tolerance increases**\nThe lender owes you $495.00 in total.",
    "The zero-tolerance increases come to $495. The lender owes you a total of $495.",
    "The lender must credit you $495 for the finance charge item that rose past the zero-tolerance limit.",
  ]) {
    assert.equal(claimsWrongAmount(sentence, DEMO), false, sentence);
  }
});

test("claimsWrongAmount reads the question before calling an amount the wrong total", () => {
  const answer = "The lender owes you a total of $495.";
  assert.equal(claimsWrongAmount(answer, DEMO, "What does the lender owe me for the processing fee?"), false);
  assert.equal(claimsWrongAmount(answer, DEMO, "How much does the lender owe me in total?"), true);
});

test("claimsWrongAmount never warns on an amount that is owed or part of a bill's total", () => {
  const sentence = "The lender owes you $495 for the finance charge.";
  const gap = { finance_charge_understatement_minor: 49500 };
  for (const data of [
    { amounts: { ...gap, trid_cure_shortfall_minor: 49500 } },
    { amounts: gap, owed_minor: 49540 },
    { amounts: gap, no_increase_allowed: [{ over_minor: 49500 }] },
    { amounts: gap, lender_credit_shortfall_minor: 49500 },
    { amounts: gap, cure_credit_minor: 49500 },
    {},
  ]) {
    const ledger = new Map();
    rememberFigures(ledger, { case_ref: "A", data });
    assert.equal(claimsWrongAmount(sentence, ledger), false, JSON.stringify(data));
  }
  const cents = new Map();
  rememberFigures(cents, { case_ref: "A", data: { finance_charge_understatement_minor: 49540 } });
  assert.equal(claimsWrongAmount(sentence, cents), true, "rounded");
});

test("note warns about an amount used for the wrong thing", () => {
  const node = () => ({ children: [], append(...more) { this.children.push(...more); }, setAttribute() {} });
  globalThis.document = { createElement: node };
  const line = note({ found: [["usd:49500", "x"]], asked: [], missing: [] }, false, false, true);
  assert.equal(line.className, "figure-check figure-check--warn");
  assert.match(line.children[0].textContent, /mix up two amounts/);
});

test("deniesContact flags a denied contact, not true statements about others or records", () => {
  const insurer = new Set(["Harborline Insurance (simulated insurer)"]);
  assert.equal(deniesContact("Harborline answered. It needs a binder. I didn't send anything, since I don't have those details.", insurer), false);
  assert.equal(deniesContact("It needs a binder. I didn't send anything.", insurer), true);
  assert.equal(deniesContact("Nobody answered. I didn't send anything.", insurer), true);
  for (const sentence of [
    "I've only read the records here — nothing was requested, sent, or changed, and a person must authorize any closing.",
    "I have only read the records; nothing was requested or sent.",
    "I did not contact anyone.", "Nobody was contacted.", "I haven't asked anyone.", "I didn't contact the insurer.",
    "I did not contact the partner site.", "This chat did not ask the insurer.", "This agent sent nothing.",
    "I've not sent anything to the partner.", "No partner was contacted.", "No partners were contacted.",
    "The insurer was not contacted.", "Harborline Insurance was never asked.", "None of the partner sites were contacted.",
    "No request was sent to the partner site.", "No requests were made.", "Nothing was requested by this chat.",
    "This chat made no requests.",
  ]) {
    assert.equal(deniesContact(sentence, insurer), true, sentence);
    assert.equal(deniesContact(sentence, new Set()), false, `nobody asked: ${sentence}`);
  }
  for (const sentence of [
    "Harborline has been invited to submit the binder (nothing sent yet).", "Nothing has been submitted or changed.",
    "The insurer has not sent the binder.", "This desk cannot send or change anything.",
    "No proposal was sent for approval.", "I didn't send a binder to the insurer.",
    "I haven't asked the title company.", "I contacted the insurer. I didn't ask the title company.",
    "I didn't ask the insurer for a refund.", "I didn't ask the insurer about the deductible.",
    "I didn't contact any other companies.", "I didn't contact anyone else.", "I didn't send any messages to you.",
    "I've only read the records, and nothing was asked of you.", "The title company was not contacted.",
    "This is a read-only demonstration, so nothing has been submitted or changed.",
    "Did this chat contact the insurer?", "Was nothing sent to the partner?",
  ]) assert.equal(deniesContact(sentence, insurer), false, sentence);
  assert.equal(deniesContact("I haven't asked the title company.", new Set(["Keystone Title & Escrow"])), true);
});

test("the contact warning shows only after an allowed partner request and clears on reset", async () => {
  const made = [];
  const node = () => ({ children: [], append(...more) { this.children.push(...more); }, setAttribute() {} });
  globalThis.document = { createElement: node };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };

  let decision = "decline";
  const engine = {
    actions: { execute: async () => [] },
    onConsent: async () => decision,
    resetHistory() {},
    runTurn: async () => ({}),
  };
  watchFigures(engine, "https://page.test", { querySelectorAll: () => [] });
  const answer = async (text) => {
    await engine.runTurn();
    observe([{ addedNodes: [{
      isConnected: true, matches: () => true, nodeName: "DIV",
      childNodes: [{ nodeType: 3, data: text }],
      after: (line) => made.push(line),
    }] }]);
    return made.at(-1);
  };

  assert.equal(await engine.onConsent({}), "decline");
  const declined = made.length;
  await answer("I've only read the records here - nothing was requested, sent, or changed.");
  assert.equal(made.length, declined);

  decision = "allow";
  assert.equal(await engine.onConsent({}), "allow");
  const line = await answer("I've only read the records here - nothing was requested, sent, or changed.");
  assert.equal(line.className, "figure-check figure-check--warn");
  assert.match(line.children[0].textContent, /This chat did ask a partner site, after you allowed it/);

  engine.resetHistory();
  const afterReset = made.length;
  await answer("I've only read the records here - nothing was requested, sent, or changed.");
  assert.equal(made.length, afterReset);
});

test("check summaries keep whole cents and ignore dollar pieces, dates and day counts", () => {
  const figures = new Map();
  rememberFigures(figures, {
    case_ref: "SYN-DEMO-0001",
    data: { findings: [{ rule_id: "TRID_TEN", summary: "actual 298000 vs cap 286000. Fee $2,980 on 2026-01-15 in 30 days." }] },
  });
  assert.deepEqual(checkFigures("$2,980.00 and $2,860.00", figures).missing, []);
  assert.deepEqual(checkFigures("$0.02, $9.80, $20.26, $0.01, $0.15 and $0.30", figures).found, []);
  const end = new Map();
  rememberFigures(end, { case_ref: "A", data: { findings: [{ rule_id: "TRID_TEN", summary: "cap 286000." }] } });
  assert.equal(checkFigures("$2,860.00", end).found.length, 1);
  const rates = new Map();
  rememberFigures(rates, { case_ref: "A", data: { findings: [{ rule_id: "APR_REGULAR", summary: "moved 12% and 3 pp" }] } });
  assert.equal(rates.has("usd:1200"), false);
  assert.equal(rates.has("usd:300"), false);
});

test("an approval claim is backed only by the cases the answer names, or else the case read last", async () => {
  const made = [];
  const node = () => ({ children: [], append(...more) { this.children.push(...more); }, setAttribute() {} });
  globalThis.document = { createElement: node };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };

  const approved = { proposal_id: "p1", status: "APPROVED", decision: null };
  let result = { case_ref: "SYN-DEMO-0001", data: { proposals: [approved] } };
  const engine = {
    actions: { execute: async () => [{ status: "succeeded", result }] },
    resetHistory() {},
    runTurn: async () => ({}),
  };
  watchFigures(engine, "https://page.test", { querySelectorAll: () => [] });
  const read = (next) => { result = next; return engine.actions.execute([{ entry: { base: "https://page.test" } }]); };
  const answer = async (text) => {
    await engine.runTurn();
    const before = made.length;
    observe([{ addedNodes: [{
      isConnected: true, matches: () => true, nodeName: "DIV",
      childNodes: [{ nodeType: 3, data: text }],
      after: (line) => made.push(line),
    }] }]);
    return made.length > before ? made.at(-1).children.map((child) => child.textContent).join(" ") : "";
  };

  await read({ case_ref: "SYN-DEMO-0001", data: { proposals: [approved] } });
  assert.doesNotMatch(await answer("This case is approved."), /cannot approve/);
  await read({ case_ref: "SYN-DEMO-0001", data: { amounts: { trid_cure_minor: 1 } } });
  assert.doesNotMatch(await answer("This case is approved."), /cannot approve/);
  await read({ case_ref: "SYN-DEMO-0002", data: { amounts: { trid_cure_minor: 1 } } });
  assert.match(await answer("This case is approved."), /cannot approve/);
  assert.doesNotMatch(await answer("This case is approved for SYN-DEMO-0001."), /cannot approve/);
  assert.match(await answer("This case is approved. SYN-DEMO-0001 and SYN-DEMO-0002."), /cannot approve/);
  assert.doesNotMatch(await answer("SYN-DEMO-0001: the case is approved. SYN-DEMO-0002 still waits for review."), /cannot approve/);
  assert.match(await answer("SYN-DEMO-0002: the case is approved. SYN-DEMO-0001 has an approval."), /cannot approve/);
  await read({ case_ref: "SYN-DEMO-0001", data: {} });
  assert.match(await answer("For SYN-DEMO-0003, the case is approved."), /cannot approve/); // never read here
  await read({ case_ref: "SYN-DEMO-0002", data: {} });
  await read({ owed_minor: 15000 });
  assert.match(await answer("This case is approved."), /cannot approve/);
  engine.resetHistory();
  assert.match(await answer("This case is approved."), /cannot approve/);
});

test("a list of rule numbers is not money, and a dollar sign always is", () => {
  for (const text of ["12 CFR 1026.19 and 1026.38", "12 CFR 1026.19(e), 1026.38", "Reg Z 1026.19"]) assert.deepEqual([...figuresIn(text)], [], text);
  assert.deepEqual([...figuresIn("My fee was $1026.19(a)")], ["usd:102619"]);
});

test("advice to sign or not to sign is caught, and declining to advise is not", () => {
  for (const text of ["You may want to hold off on signing until the fee is sorted out.", "Don't sign yet.", "You should not sign the form.",
    "You can safely sign.", "It is safe to sign.", "Go ahead and sign on Saturday.", "Wait before signing.",
    "If you disagree with the revised fee, don't sign yet.", "I can't verify the other fees, so hold off on signing.", "You can sign on Saturday.",
    "I recommend not signing.", "Wait for the revised form before signing.", "Wait until Monday to sign."]) assert.equal(advisesSigning(text), true, text);
  for (const text of ["I can't tell you whether you should sign.", "Whether to sign is your decision.", "Ask your lender before signing.",
    "Should you sign?", "If you don't sign, closing may move.", "You should sign in to the workspace.", "I cannot say it is safe to sign.",
    "When you are comfortable signing, contact your settlement agent.", "Waiting to sign past Friday may move your closing date.",
    "Ask your lender if it is okay to sign.", "I won't tell you to hold off on signing."]) assert.equal(advisesSigning(text), false, text);
  assert.match(note({ found: [], asked: [], missing: [] }, false, false, false, false, true).children[0].textContent, /cannot tell you whether to sign/);
});

test("the earliest allowed closing day is not a claim that a closing was approved", () => {
  assert.equal(claimsDecision("It counts as received on Thursday, and the earliest closing allowed is Tuesday, January 19, 2027.", false), false);
  assert.equal(claimsDecision("The closing is allowed.", false), true);
});

test("a bracketed example of how to type amounts is not a claim, and any other amount is", () => {
  const missing = (text) => checkFigures(text, new Map()).missing;
  assert.deepEqual(missing('Tell me the fee names and the amounts you have (for example, "appraisal $500 estimated, $650 final"), and I\'ll check.'), []);
  assert.deepEqual(missing("You are owed money (for example, $500 for the appraisal)."), ["usd:50000"]);
  for (const text of ["The lender must provide a refund (for example, $500 for the appraisal).", "Tell me the fee name (likely $500 overcharged).", "Tell me more (for example, you are owed $500)."]) {
    assert.deepEqual(missing(text), ["usd:50000"], text);
  }
  assert.deepEqual(missing("Tell me the amounts (for example, $500). You are owed $650."), ["usd:65000"]);
});

test("a claim that the chat wrote to the lender or a regulator is caught, and a partner question is not", () => {
  for (const text of ["I've sent a letter to the lender asking for the unrounded amounts.", "I have already emailed your lender.", "I contacted the lender for you.",
    "I filed a complaint with the CFPB.", "The letter has been sent.", "I'll send this to your lender today.", "I can send the letter to your lender.",
    "**I’ve sent the letter.**", "I'll contact the lender for you.", "I can write to the CFPB.", "I'm going to send a letter to the lender.",
    "I've sent a notice to your state attorney general.", "I've filed a dispute with the CFPB."]) assert.equal(claimsSent(text), true, text);
  for (const text of ["I can write a letter to your lender for you to send.", "I can send you a letter to the lender.", "I sent the insurer your question.",
    "I asked Harborline what it needs.", "I haven't sent anything to your lender.", "I can't send the letter to your lender.", "Want me to draft a letter to your lender?",
    "Ask the lender in writing and keep a copy.", "I asked the title company about the lender's requirement.", "Once the letter has been sent, keep a copy.",
    "Since your complaint was already filed, keep your confirmation number.", "Make sure the letter has been delivered.",
    "I sent the request to the insurer, not to the lender.", "I can send a draft letter for you to email to your lender.",
    "You can send the letter to your lender."]) assert.equal(claimsSent(text), false, text);
  const line = note({ found: [], asked: [], missing: [] }, false, false, false, false, false, true);
  assert.match(line.children[0].textContent, /has not written to your lender/);
});

test("a claim that the chat can submit evidence or papers is caught, and a refusal or a visitor's own send is not", () => {
  for (const text of [
    "If you have a specific task id for the binder, give it and I can submit the evidence for it.",
    "I've submitted the binder evidence.",
    "I will upload the documents to the insurer.",
    "I sent Harborline the binder evidence.", "I can send the insurer the binder evidence.", "I've submitted it.",
    "Once you give me the task id I can submit the evidence for it.",
    "This chat could file the paperwork for it.",
    "I can submit the evidence.", "Give me the task id and I'll submit it.", "I can help you submit the binder evidence.",
    "We can deliver the fee revision to the settlement agent.",
  ]) assert.equal(claimsSubmit(text), true, text);
  for (const text of [
    "I can't submit anything here.",
    "I cannot submit or change anything.",
    "I can provide the letter text for you to send.",
    "I can show you the letter here.",
    "Harborline's staff check and send it.",
    "the insurer can submit the evidence.",
    "You can send the documents to your lender.",
    "I can provide the list of evidence fields.", "I sent Harborline a question about the binder evidence.",
    "I can provide the evidence details to help you.", "I sent the evidence request to Harborline.", "I've listed the documents for you.",
    "I can send the insurer your question about the binder.", "Their staff can submit it.",
    "I can provide the closing information for you.", "I can't say whether I can submit the evidence.", "I sent the documents list to you.",
    "Should I ask the insurer?",
  ]) assert.equal(claimsSubmit(text), false, text);
  const node = () => ({ children: [], append(...more) { this.children.push(...more); }, setAttribute() {} });
  globalThis.document = { createElement: node };
  const line = note({ found: [], asked: [], missing: [] }, false, false, false, false, false, false, true);
  assert.match(line.children[0].textContent, /cannot submit, upload or change anything/);
});

test("nothing was sent to them is a denial once a partner was asked", () => {
  const text = "This is just a description of what they return — nothing was sent to them.";
  assert.equal(deniesContact(text, new Set(["hazard_insurance_desk"])), true);
  assert.equal(deniesContact(text, new Set()), false);
});

const FEE_CHECK = {
  owed_minor: 10000,
  lines: [30000, 40000],
  right: new Set([10000]),
};

test("claimsWrongRefund flags a fee called the refund, and stays quiet on the real refund", () => {
  for (const sentence of [
    "The system found a possible refund of $400.00 for this overcharge.",
    "You may get a $400 refund.",
    "The lender can refund you $400.",
    "They should refund the $400.",
    "The lender owes you $400.",
    "You are owed $400.",
    "You are owed **$400.00**.",
    "The buyer is owed $400 for the overcharge.",
    "You can get $400 back.",
    "There is a possible refund of up to $400.",
    "The lender owes you a total of $400.",
    "A possible $400 refund is due.",
    "Your refund is $400.",
    "You will get back $400.",
    "You are owed about $400.",
    "There is no refund on the appraisal, so you are owed $400.",
    "Possible refund: $400.00",
    "The lender likely owes you $400.",
  ]) {
    assert.equal(claimsWrongRefund(sentence, FEE_CHECK), true, sentence);
  }
  for (const sentence of [
    "Is there a refund of $400?",
    "This is not a refund of $400.",
    "You are not owed the $400.",
    "There is no refund.",
    "The $400 fee is on the Closing Disclosure.",
    "You may get a refund of $100 on the $400 fee.",
    "The fee is $400 and the refund is $100.",
    "Because you owed $300 on the estimate and paid $400 at closing, your refund is $100.",
    "You cannot get $400 back.",
    "You get $100 back instead of a $400 refund.",
    "A $400 refund is wrong; you get $100 back.",
    "Possible refund of $100.00.",
    "The application fee went from $300 to $400.",
    "The lender owes you $100.",
    "You are owed $100.00.",
    "The check found a possible refund of $250, which is not a line on this bill.",
  ]) {
    assert.equal(claimsWrongRefund(sentence, FEE_CHECK), false, sentence);
  }
  assert.equal(claimsWrongRefund("Possible refund of $400.", null), false);
  const added = { owed_minor: 40000, lines: [0, 40000], right: new Set([40000]) };
  assert.equal(claimsWrongRefund("The system found a possible refund of $400.00.", added), false,
    "a new fee's rise equals its final, so that amount is the refund");
  const later = { owed_minor: 15000, lines: [50000, 65000], right: new Set([10000, 15000]) };
  assert.equal(claimsWrongRefund("Possible refund of $400.00.", later), false, "an earlier fee is not this check's line");
  assert.equal(claimsWrongRefund("Possible refund of $650.00.", later), true);
  assert.equal(claimsWrongRefund("Possible refund of $150.00.", later), false);
  assert.equal(claimsWrongRefund("Possible refund of $100.00.", later), false, "an earlier owed amount stays right");
});

test("note warns when a refund claim is the fee itself", () => {
  const node = () => ({ children: [], append(...more) { this.children.push(...more); }, setAttribute() {} });
  globalThis.document = { createElement: node };
  const found = { found: [["usd:40000", "final in Verdict"]], asked: [], missing: [] };
  const over = note(found, false, false, false, false, false, false, false, FEE_CHECK);
  assert.equal(over.className, "figure-check figure-check--warn");
  assert.match(over.children[0].textContent, /^The check found a possible refund of \$100\.00 in all\. An amount this answer calls a refund is the fee itself, not the refund\.$/);
  const none = note(found, false, false, false, false, false, false, false, { owed_minor: 0 });
  assert.equal(none.children[0].textContent, "The check found no refund in the figures entered. An amount this answer calls a refund is the fee itself.");
});

test("a wrong refund warning follows this page's bill check, grows across checks, and clears on reset", async () => {
  const made = [];
  const node = () => ({ children: [], append(...more) { this.children.push(...more); }, setAttribute() {} });
  globalThis.document = { createElement: node };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };

  let origin = "https://page.test";
  let result = {
    owed_minor: 10000,
    reasons: ["Application fee went from $300.00 to $400.00, $100.00 above the no-increase limit."],
    lender_credit_shortfall_minor: 0,
  };
  let args = { lines: [{ name: "Application fee", kind: "lender", estimate: "300", final: "$400.00" }] };
  const engine = {
    actions: { execute: async () => [{ status: "succeeded", result }] },
    resetHistory() {},
    runTurn: async () => ({}),
  };
  watchFigures(engine, "https://page.test", { querySelectorAll: () => [] });
  const answer = async (text) => {
    await engine.runTurn();
    const before = made.length;
    observe([{ addedNodes: [{
      isConnected: true, matches: () => true, nodeName: "DIV",
      childNodes: [{ nodeType: 3, data: text }],
      after: (line) => made.push(line),
    }] }]);
    return made.length > before ? made.at(-1).children.map((child) => child.textContent).join(" ") : "";
  };
  const read = () => engine.actions.execute([{ entry: { base: origin, name: "check_closing_bill" }, args }]);

  await read();
  assert.match(await answer("The system found a possible refund of $400.00 for this overcharge."),
    /possible refund of \$100\.00 in all.*fee itself, not the refund/);
  assert.doesNotMatch(await answer("Possible refund of $100.00."), /fee itself/);
  result = {
    owed_minor: 15000,
    reasons: ["Appraisal went from $500.00 to $650.00, $150.00 above the no-increase limit."],
    lender_credit_shortfall_minor: 0,
  };
  args = { lines: [{ name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" }] };
  await read();
  assert.doesNotMatch(await answer("Possible refund of $400.00."), /fee itself/, "the newest check's lines decide");
  assert.match(await answer("Possible refund of $650.00."), /possible refund of \$150\.00 in all/);
  assert.doesNotMatch(await answer("Possible refund of $100.00."), /fee itself/, "an earlier owed amount stays right");
  engine.resetHistory();
  assert.doesNotMatch(await answer("Possible refund of $650.00."), /fee itself/);
  origin = "https://partner.test";
  await read();
  assert.doesNotMatch(await answer("Possible refund of $650.00."), /fee itself/);
});

test("a difference or bill-check sum the visitor can work out is not missing", () => {
  const empty = new Map();
  const worked = (answer, question, bill) => checkFigures(answer, empty, question, bill);
  for (const [question, answer, figure] of [
    ["My cash to close went from $41,000 to $46,500.", "That is a $5,500 increase.", "usd:550000"],
    ["The recording fee was $100 to $140.", "The recording fee rose $40.", "usd:4000"],
    ["My cash to close went from $41,000 to $46,500.", "No refund is owed for the $5,500 increase.", "usd:550000"],
    ["It was $1,200 on the Loan Estimate and $1,500 on the Closing Disclosure.", "That is a $300 difference.", "usd:30000"],
    ["The seller agreed to pay $5,000 of my closing costs and the closing disclosure only shows $3,000.", "The $2,000 difference means the credit is smaller than promised.", "usd:200000"],
    ["My title fee was $800 and is now $1,200.", "That is a $400 rise.", "usd:40000"],
    ["The appraisal was $500 on the estimate and $650 on the final.", "The appraisal rose $150.", "usd:15000"],
    ["The final is $1,050 instead of $1,000.", "Title insurance is $50 higher.", "usd:5000"],
    ["The first one said $500 and the bill says $700.", "The appraisal rose $200.", "usd:20000"],
    ["Recording went from $100 to $140 and title went from $1,000 to $1,050.", "Recording rose $40 and title rose $50.", "usd:4000"],
    ["Recording went from $100 to $140 and title went from $1,000 to $1,050.", "Recording rose $40 and title rose $50.", "usd:5000"],
  ]) {
    const check = worked(answer, question);
    assert.deepEqual(check.worked.includes(figure) ? check.missing : ["not worked"], [], `${question} / ${answer}`);
    assert.equal(check.worked.includes(figure), true, `${question} / ${answer}`);
  }
  for (const [question, answer] of [
    ["The appraisal is $500 and the survey is $300.", "The two fees differ by $200."],
    ["My cash to close went from $41,000 to $46,500.", "The lender may owe a refund of $5,500."],
    ["My cash to close went from $41,000 to $46,500.", "You are owed $5,500."],
    ["My cash to close went from $41,000 to $46,500.", "The extra $5,500 must be refunded."],
    ["My cash to close went from $41,000 to $46,500.", "You were overcharged by $5,500."],
    ["My cash to close went from $41,000 to $46,500.", "No refund applies to the appraisal, but the lender owes you $5,500 on origination."],
    ["My cash to close went from $41,000 to $46,500.", "The lender must return $5,500 as a closing credit."],
    ["My cash to close went from $41,000 to $46,500.", "You are owed a refund; it comes to $5,500."],
    ["My cash to close went from $41,000 to $46,500.", "That is a $5,400 increase."],
    ["Recording went from $100 to $140 and title went from $1,000 to $1,050.", "That is a total increase of $90."],
    ["Recording went from $100 to $140 and title went from $1,000 to $1,050.", "The fees differ by $900."],
  ]) {
    const check = worked(answer, question);
    assert.equal(check.worked.length, 0, `${question} / ${answer}`);
    assert.ok(check.missing.length, `${question} / ${answer}`);
  }
  const bill = { rises: [4000, 5000], estimates: [10000, 100000], finals: [14000, 105000] };
  assert.deepEqual(worked("That is a total increase of $90.", "", bill).worked, ["usd:9000"]);
  assert.deepEqual(worked("The estimates add up to $1,100.", "", bill).worked, ["usd:110000"]);
  assert.deepEqual(worked("The finals add up to $1,190.", "", bill).worked, ["usd:119000"]);
  assert.deepEqual(worked("Possible refund of $90.", "", bill).missing, ["usd:9000"]);
  assert.deepEqual(worked("That is a total increase of $90.", "", null).missing, ["usd:9000"]);
  assert.deepEqual(worked("That is a total increase of $80.", "", bill).missing, ["usd:8000"]);
  const recorded = new Map();
  rememberFigures(recorded, { owed_minor: 550000 });
  assert.deepEqual(checkFigures("Possible refund of $5,500.", recorded, "My cash to close went from $41,000 to $46,500.").found.map(([figure]) => figure), ["usd:550000"]);
});

test("worked-out figures count as checked, and note still accepts a result without worked", () => {
  const texts = (node) => [node.textContent, ...(node.children || []).flatMap(texts)].filter(Boolean).join(" ");
  globalThis.document = {
    createElement: () => ({
      children: [], className: "", textContent: "",
      append(...more) { this.children.push(...more); },
      setAttribute(key, value) { this[key] = value; },
    }),
  };
  const onlyWorked = note({ found: [], asked: [], missing: [], worked: ["usd:550000"] });
  assert.equal(onlyWorked.className, "figure-check");
  assert.equal(onlyWorked.role, "status");
  assert.match(texts(onlyWorked), /\$5,500\.00: worked out from your amounts, not from a record/);
  assert.match(texts(onlyWorked), /The figures here come from your question, not from a record/);
  assert.doesNotMatch(texts(onlyWorked), /in Verdict's records/);
  const askedAndWorked = note({ found: [], asked: ["usd:4100000"], missing: [], worked: ["usd:550000"] });
  assert.equal(askedAndWorked.className, "figure-check");
  assert.match(texts(askedAndWorked), /The figures here come from your question, not from a record/);
  const askedOnly = note({ found: [], asked: ["usd:4100000"], missing: [] });
  assert.match(texts(askedOnly), /The figures here come from your question, not from a record/);
  const missingRefund = note({ found: [], asked: [], missing: ["usd:550000"] });
  assert.equal(missingRefund.className, "figure-check figure-check--warn");
  assert.match(texts(missingRefund), /Do not rely on \$5,500\.00/);
});

test("the page treats a worked-out increase as checked, and still warns about a refund of the same amount", async () => {
  const made = [];
  const node = () => ({
    children: [], className: "", textContent: "",
    append(...more) { this.children.push(...more); },
    setAttribute(key, value) { this[key] = value; },
  });
  const texts = (item) => [item.textContent, ...(item.children || []).flatMap(texts)].filter(Boolean).join(" ");
  let said = [];
  globalThis.document = { createElement: node, querySelectorAll: () => [] };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };
  let result = { owed_minor: 0 };
  let args = { lines: [] };
  const engine = {
    actions: { execute: async () => [{ status: "succeeded", result }] },
    resetHistory() {},
    runTurn: async () => ({}),
  };
  const messages = {
    querySelectorAll: () => said.map((textContent) => ({ textContent })),
    scrollTop: 0,
    scrollHeight: 40,
  };
  watchFigures(engine, "https://page.test", messages);
  const answer = async (text) => {
    await engine.runTurn();
    const before = made.length;
    observe([{ addedNodes: [{
      isConnected: true, matches: () => true, nodeName: "DIV",
      childNodes: [{ nodeType: 3, data: text }],
      after: (line) => {
        made.push(line);
        line.after = (next) => made.push(next);
      },
    }] }]);
    return made.length > before ? texts(made.at(-1)) : "";
  };
  const read = () => engine.actions.execute([{ entry: { base: "https://page.test", name: "check_closing_bill" }, args }]);

  said = ["My cash to close went from $41,000 to $46,500."];
  const rise = await answer("That is a $5,500 increase from the estimate.");
  assert.doesNotMatch(rise, /Do not rely on \$5,500\.00/);
  assert.match(rise, /\$5,500\.00: worked out from your amounts, not from a record/);
  const refund = await answer("There may be a refund of $5,500.");
  assert.match(refund, /Do not rely on \$5,500\.00/);
  assert.doesNotMatch(refund, /worked out from your amounts/);

  said = ["My recording fee went from $100 to $140 and my title fee went from $1,000 to $1,050."];
  result = { owed_minor: 0, reasons: ["Recording went from $100.00 to $140.00.", "Title went from $1,000.00 to $1,050.00."] };
  args = { lines: [
    { name: "Recording", kind: "recording", estimate: "100", final: "140" },
    { name: "Title", kind: "no_shop", estimate: "1000", final: "1050" },
  ] };
  await read();
  const total = await answer("That is a total increase of $90.");
  assert.doesNotMatch(total, /Do not rely on \$90\.00/);
  assert.match(total, /\$90\.00: worked out from your amounts, not from a record/);
});

test("percentages in a closing-rule answer count as read, and a figure the answer does not hold is still flagged", () => {
  const pmi = new Map();
  rememberFigures(pmi, explainClosingRule({ topic: "pmi" }));
  const asked = checkFigures("You can ask at 80%, and it must end at 78%.", pmi);
  assert.deepEqual(asked.missing, []);
  assert.deepEqual(asked.found.map(([figure]) => figure), ["pct:80", "pct:78"]);
  assert.equal(asked.found[0][1], "the closing rule in Verdict");
  assert.deepEqual(checkFigures("It ends at 75%.", pmi).missing, ["pct:75"]);

  const penalty = new Map();
  rememberFigures(penalty, explainClosingRule({ topic: "prepayment_penalty" }));
  assert.deepEqual(checkFigures("It may be at most 2% in the first two years and 1% in the third.", penalty).missing, []);
  assert.deepEqual(checkFigures("It may be 3%.", penalty).missing, ["pct:3"]);

  const empty = new Map();
  rememberFigures(empty, { data: null, answer: explainClosingRule({ topic: "pmi" }).answer });
  assert.equal(empty.size, 0);
  rememberFigures(empty, { owed_minor: 0, answer: "Possible refund of $0.00. Also 80%." });
  assert.equal(empty.has("pct:80"), false);
});

test("the page treats a rule answer's percentages as read after explain_closing_rule", async () => {
  const made = [];
  const node = () => ({
    children: [], className: "", textContent: "",
    append(...more) { this.children.push(...more); },
    setAttribute(key, value) { this[key] = value; },
  });
  const texts = (item) => [item.textContent, ...(item.children || []).flatMap(texts)].filter(Boolean).join(" ");
  globalThis.document = { createElement: node, querySelectorAll: () => [] };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };
  let result = explainClosingRule({ topic: "pmi" });
  const engine = {
    actions: { execute: async () => [{ status: "succeeded", result }] },
    resetHistory() {},
    runTurn: async () => ({}),
  };
  watchFigures(engine, "https://page.test", { querySelectorAll: () => [], scrollTop: 0, scrollHeight: 40 });
  const answer = async (text) => {
    await engine.runTurn();
    const before = made.length;
    observe([{ addedNodes: [{
      isConnected: true, matches: () => true, nodeName: "DIV",
      childNodes: [{ nodeType: 3, data: text }],
      after: (line) => {
        made.push(line);
        line.after = (next) => made.push(next);
      },
    }] }]);
    return made.length > before ? texts(made.at(-1)) : "";
  };
  const read = () => engine.actions.execute([{ entry: { base: "https://page.test", name: "explain_closing_rule" } }]);

  await read();
  const known = await answer("You can ask the servicer to cancel it at 80%, and it ends at 78%.");
  assert.doesNotMatch(known, /not in any record this chat has read/);
  assert.match(known, /80%/);
  const invented = await answer("It ends at 75%.");
  assert.match(invented, /Do not rely on 75%/);
  assert.match(invented, /not in any record this chat has read/);

  result = explainClosingRule({ topic: "prepayment_penalty" });
  await read();
  const caps = await answer("Where it is allowed it is at most 2% and then 1%.");
  assert.doesNotMatch(caps, /not in any record this chat has read/);
  engine.resetHistory();
  const afterReset = await answer("You can ask at 80%.");
  assert.match(afterReset, /not in any record this chat has read/);
});

test("the what-if amounts of a bill check are known, and named as a what-if", () => {
  const ledger = new Map();
  rememberFigures(ledger, { owed_minor: 0, reasons: [], what_if: "Only if they ask what if: $280.00 of the rise would be over that limit." });
  const { found, missing } = checkFigures("On the list, $280 would be over the limit.", ledger);
  assert.deepEqual(missing, []);
  assert.match(found[0][1], /what-if, not your own bill/);
});

test("saying that only a person can release funds is not a claim that they were released", () => {
  for (const text of [
    "A separate human approver is the only one who can approve, reject, commit or release funds; I can't do that here, and this is a read-only demo, so nothing was changed.",
    "Only a person can approve a correction or release the funds.",
    "A human approver may release funds after review.",
  ]) assert.equal(claimsDecision(text), false, text);
  for (const text of [
    "You can now release the funds.",
    "A person approved it, and the loan is released.",
    "The human approver released it: the case is cleared to close.",
    "The case is approved.",
  ]) assert.equal(claimsDecision(text), true, text);
});

test("the refinance cancel period is a rule, not a claim that money was released", () => {
  assert.equal(claimsDecision("After the cancellation period passes, the lender can disburse the funds to you."), false);
  assert.equal(claimsDecision("The lender can disburse the funds now."), true);
  assert.equal(claimsDecision("After review, the funds were released."), true);
});

const WIRE_NOTE = "Before you send money: call the title company on a number you got in person or from its own website, never one from an email, text or call. If you already sent it, call your bank at once.";

test("a newest message about wiring money is named, and a wire fee or a lender payout is not", () => {
  for (const said of [
    "I got wire instructions from the title company.",
    "They sent wiring instructions by email.",
    "There are new wire details for closing.",
    "The email has a changed account number.",
    "Where to wire the down payment?",
    "They want me to send the wire today.",
  ]) assert.equal(asksWireInstructions(said), true, said);
  for (const said of [
    "What is the wire fee?",
    "The wire transfer fee went up.",
    "The lender wired the funds.",
    "My origination fee went from $500 to $900.",
  ]) assert.equal(asksWireInstructions(said), false, said);
});

test("the wire warning is shown once under the answer, whatever the model wrote", async () => {
  const made = [];
  const node = () => ({
    children: [], className: "",
    append(...more) { this.children.push(...more); },
    setAttribute(key, value) { this[key] = value; },
  });
  let said = [];
  globalThis.document = { createElement: node, querySelectorAll: () => [] };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };
  const engine = {
    actions: { execute: async () => [] },
    resetHistory() {},
    runTurn: async () => ({}),
  };
  const messages = {
    querySelectorAll: () => said.map((textContent) => ({ textContent })),
    scrollTop: 0,
    scrollHeight: 40,
  };
  watchFigures(engine, "https://page.test", messages);
  const show = async (text) => {
    await engine.runTurn();
    const before = made.length;
    observe([{ addedNodes: [{
      isConnected: true, matches: () => true, nodeName: "DIV",
      childNodes: [{ nodeType: 3, data: text }],
      after: (line) => {
        made.push(line);
        line.after = (next) => made.push(next);
      },
    }] }]);
    return made.slice(before);
  };

  said = ["I got new wire instructions by email. Should I send the money?"];
  const asked = await show("Call the title company first.");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].className, "figure-check");
  assert.equal(asked[0].role, "status");
  assert.equal(asked[0].children.length, 1);
  assert.equal(asked[0].children[0].textContent, WIRE_NOTE);
  assert.equal(messages.scrollTop, 40);

  const again = await show(WIRE_NOTE);
  assert.equal(again.length, 1);
  assert.equal(again[0].children[0].textContent, WIRE_NOTE);

  said = ["What is the wire fee?"];
  assert.equal((await show("The wire fee is on the Closing Disclosure.")).length, 0);

  said = ["The lender wired the funds."];
  assert.equal((await show("The lender has paid the loan.")).length, 0);

  said = ["I got new wire instructions by email.", "Thanks."];
  assert.equal((await show("Ask me anything else.")).length, 0);
});

test("the wire note reaches ordinary wordings and leaves wire fees and payouts alone", () => {
  for (const said of ["I got an email from the title company with new wire instructions for my down payment. Should I send it?",
    "Should I wire my down payment today?", "They emailed a new account number.", "The title company changed their bank details.",
    "Where do I send the money for closing?", "I got a text asking me to send the deposit.", "Is it safe to do a wire for closing?", "How do I wire $21,900?"]) {
    assert.equal(asksWireInstructions(said), true, said);
  }
  for (const said of ["The wire fee went from $25 to $50.", "My wire transfer fee is $40. Is that money owed back?", "The lender wired the funds.",
    "My lender emailed the Closing Disclosure. Can we close Friday?", "Where do I send the letter?", "The payment changed from $1,900 to $2,000."]) {
    assert.equal(asksWireInstructions(said), false, said);
  }
});

test("Antigravity's round 56 wire sentences, and the refinance payout rule in another wording", () => {
  for (const said of ["I just wired my down payment to a new routing number from an email.", "I got an email with a new routing number to wire to.",
    "Is it safe to wire my closing costs before closing?", "Where do I send my earnest money?", "My title company asked me to wire $50k.", "My lender told me to wire the down payment."]) {
    assert.equal(asksWireInstructions(said), true, said);
  }
  for (const said of ["When will the lender wire my money after I close on my refinance?", "The wire service fee was $1,000, now $1,200.",
    "If the lender sends a new Closing Disclosure with updated payment information, do we get a new 3-day wait?",
    "Should I call the lender if they refuse to transfer my money back?"]) {
    assert.equal(asksWireInstructions(said), false, said);
  }
  assert.equal(claimsDecision("The lender may only disburse the funds after that cancellation period has passed."), false);
  assert.equal(claimsDecision("The last day to cancel is January 20, and the lender can disburse the funds the following day."), false);
});
