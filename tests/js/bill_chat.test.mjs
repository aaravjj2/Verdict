// The public chat's guards around a typed bill check: a guessed closing date is dropped,
// and the page says how each fee was sorted.
// Run: node --test tests/js/bill_chat.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { askForCredit, askWhoChose, askWhoRequired, askWhichFees, asVisitorSaid, explainRule, otherDeal, otherLoan, namesDate, notOptional, notOwnBroker, notSameAsNew, notPrepaid, notRecording, notSampleCase, sellerPromisedFee, SiteActions, withLenderReason, withNoLimitReason, withOwed, withRoomLeftReason, withSellerPromiseReason, withSigningReason, withTenPercentReason, withTransferTaxReason, withDollars, withCreditReason, withUnlockedReason, notUnlimitedTax, withWaiting, withoutGuessedDate, withoutLenderPaid, withoutSellerCredit, withRenamedReason, withLateReason, withNoLetterReason, withWhatIf, closedLongAgo } from "../../frontend/agent/site-actions.js";
import { explainClosingRule } from "../../frontend/agent/closing-rules.js";
import { checkFigures, sortNote, watchFigures } from "../../frontend/agent/figures.js";

const SCHEMA = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: {
            enum: ["no_shop", "recording", "listed"],
            "x-labels": ["Required, could not shop", "Recording fee", "Could shop, used the list"],
          },
        },
      },
    },
  },
};

const LINES = [
  { name: "Title insurance", kind: "no_shop", estimate: "1200", final: "1500" },
  { name: "Recording", kind: "recording", estimate: "150", final: "180" },
];

function stubMessages(texts) {
  globalThis.document = {
    querySelectorAll: (sel) => (sel === "#ns-msgs .ns-msg.user" ? texts.map((textContent) => ({ textContent })) : []),
    createElement: () => ({ children: [], append(...more) { this.children.push(...more); }, setAttribute() {} }),
  };
}

test("a closing date is kept only when the visitor named that day and month", () => {
  for (const text of ["We closed on December 18, 2026.", "18 Dec", "18-Dec-26", "on 12/18", "12.18.26", "2026-12-18", "the 18th of december"]) {
    assert.equal(namesDate(text, "2026-12-18"), true, text);
  }
  assert.equal(namesDate("I closed on May the 5th.", "2026-05-05"), true);
  for (const text of ["", "Closing was in December.", "The fee was $18 in December.", "It went from 1500 to 2000.",
    "For my 5/1 ARM with a 2-1 buydown, the appraisal went from $500 to $650.", "We closed on December 8."]) {
    assert.equal(namesDate(text, "2026-12-18"), false, text);
  }
  const args = { lines: LINES, closing_date: "2023-01-01" };
  stubMessages(["My estimate said title insurance $1,200. What can I get back?"]);
  assert.deepEqual(withoutGuessedDate(args), { lines: LINES });
  stubMessages(["We closed on January 1."]);
  assert.equal(withoutGuessedDate(args).closing_date, "2023-01-01");
});

test("a guess about who chose the company is refused until the visitor has answered", () => {
  const line = (kind, name = "Title fee") => ({ lines: [{ name, kind, estimate: "800", final: "1200" }] });
  const first = "My title fee was $800 and is now $1,200.";
  for (const said of [[first], ["I found out my title fee jumped from $800 to $1,200."],
    [first, "From the lender's list.", "Thanks.", "And my settlement fee went from $500 to $900."]]) {
    stubMessages(said);
    for (const kind of ["own_choice", "listed", "no_shop", "optional"]) assert.throws(() => askWhoChose(line(kind)), /lender's list/, said.at(-1));
  }
  askWhoChose(line("no_shop", "Appraisal"));
  for (const said of [[first, "no"], [first, "Yes"], [first, "They sent me there. We closed on December 18, 2026."], [first, "The lender's"], ["I found the title company myself. It went from $800 to $1,200."],
    ["My lender required the title company: $800, now $1,200."], []]) {
    stubMessages(said);
    askWhoChose(line("own_choice"));
  }
});

test("a fee from the visitor's own company comes with the reason it has no limit", () => {
  const line = { name: "Title fee", kind: "own_choice", estimate: "$800", final: "1,200.00" };
  assert.deepEqual(withNoLimitReason({ reasons: ["First."] }, { lines: [line, LINES[0]] }).reasons,
    ["First.", "Title fee rose $400.00. It has no limit, because the visitor found this company themselves. It is not in the 10% group."]);
  assert.match(withNoLimitReason({ reasons: [] }, { lines: [{ ...line, estimate: undefined }] }).reasons[0], /^Title fee has no limit/);
  const insurance = { name: "Homeowner's insurance", kind: "prepaid", estimate: "$1,200", final: "$1,500" };
  assert.deepEqual(withNoLimitReason({ reasons: [] }, { lines: [insurance] }).reasons,
    ["Homeowner's insurance rose $300.00. This kind of cost has no fixed limit. The visitor can ask the lender why it rose."]);
  for (const other of [{ estimate: "0" }, { final: "1100" }, { name: "Prepaid mortgage insurance" }]) {
    assert.deepEqual(withNoLimitReason({ reasons: [] }, { lines: [{ ...insurance, ...other }] }).reasons, []);
  }
  const hoa = { name: "HOA transfer fee", kind: "optional", estimate: "0", final: "350" };
  assert.deepEqual(withNoLimitReason({ reasons: ["First."] }, { lines: [hoa] }).reasons, ["First.",
    "HOA transfer fee was not on the estimate. It was treated as a service the lender did not require, and those have no fixed limit. If the lender required it, say so: then it may not be added like this, and it is checked again."]);
  for (const other of [{ kind: "prepaid" }, { kind: "property_tax" }, { kind: "no_shop" }, { final: "0" }, { estimate: "100" }]) {
    const reasons = withNoLimitReason({ reasons: [] }, { lines: [{ ...hoa, ...other }] }).reasons;
    if (other.estimate === "100") {
      assert.deepEqual(reasons, ["HOA transfer fee rose $250.00. This kind of cost has no fixed limit. The visitor can ask the lender why it rose."]);
    } else {
      assert.deepEqual(reasons, [], JSON.stringify(other));
    }
  }
  const same = { reasons: [] };
  assert.equal(withNoLimitReason(same, { lines: LINES }), same);
});

test("dropping a guessed date does not throw when there is no document", async () => {
  const previous = globalThis.document;
  const previousFetch = globalThis.fetch;
  delete globalThis.document;
  const posted = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    posted.push(JSON.parse(init.body));
    return Response.json({ owed_minor: 0 });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    await registered[0].execute({ lines: LINES, closing_date: "2023-01-01" });
    assert.deepEqual(posted, [{ lines: LINES }]);
  } finally {
    globalThis.fetch = previousFetch;
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("the check posts the date when the visitor named one", async () => {
  const previousFetch = globalThis.fetch;
  stubMessages(["We closed on December 18, 2026."]);
  const posted = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    posted.push(JSON.parse(init.body));
    return Response.json({ owed_minor: 0 });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const input = { lines: LINES, closing_date: "2026-12-18" };
    await registered[0].execute(input);
    assert.deepEqual(posted, [input]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("how the check sorted the fees uses the catalog labels and keeps a model fee name as text", () => {
  const made = [];
  globalThis.document = {
    createElement: (name) => {
      const node = {
        name, children: [], className: "", textContent: "", href: "",
        append(...more) { this.children.push(...more); },
        setAttribute(key, value) { this[key] = value; },
      };
      made.push(node);
      return node;
    },
  };
  const box = sortNote([{ name: "<img src=x>", kind: "listed" }, { name: "Recording", kind: "recording" }], SCHEMA);
  assert.equal(box.className, "figure-check");
  const text = box.children[0];
  assert.equal(text.textContent, "How the check sorted your fees: <img src=x>: Could shop, used the list. Recording: Recording fee. If one is wrong, say so in the chat, or set it yourself on the ");
  assert.equal(text.children[0].textContent, "bill check page");
  assert.equal(text.children[0].href, "../check/");
  assert.match(text.children[1], /revised estimate/);
});

test("the sort line sits under the answer that called the check, even with no figures, and not otherwise", async () => {
  const made = [];
  const node = () => ({
    children: [],
    append(...more) { this.children.push(...more); },
    setAttribute() {},
  });
  globalThis.document = { createElement: node, querySelectorAll: () => [] };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };

  let receipt = { status: "succeeded", result: { owed_minor: 19500, owed: "$195.00" } };
  let during = () => {};
  const engine = {
    actions: { execute: async () => [receipt] },
    resetHistory() {},
    runTurn: async () => { await during(); return {}; },
  };
  watchFigures(engine, "https://page.test", { querySelectorAll: () => [] });

  const show = async (text, sent) => {
    during = () => sent && engine.actions.execute(sent);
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
  const plan = (args, name = "check_closing_bill") => [{
    entry: { base: "https://page.test", name, inputSchema: SCHEMA },
    args,
  }];
  const sortText = (nodes) => nodes.map((n) => n.children?.[0]?.textContent || "").join(" ");

  const first = await show("The check is done.", plan({ lines: LINES }));
  assert.match(sortText(first), /How the check sorted your fees: Title insurance: Required, could not shop\. Recording: Recording fee/);
  assert.equal(first[0].className, "figure-check");

  const later = await show("Ask me anything else.");
  assert.equal(later.length, 0);

  receipt = { status: "unknown", error: "failed" };
  assert.equal((await show("The check failed.", plan({ lines: LINES }))).length, 0);

  receipt = { status: "succeeded", result: { owed_minor: 0 } };
  assert.equal((await show("Your private bill was checked.", plan({}))).length, 0);

  await engine.actions.execute(plan({ lines: LINES }));
  assert.equal((await show("The turn before was stopped.")).length, 0);
});

test("cash to close passed as a lender credit is refused unless the visitor named a credit", () => {
  const cash = { lender_credit_estimate: "20000", lender_credit_final: "24000" };
  stubMessages(["My cash to close went from $20,000 to $24,000. Can I get that back?"]);
  assert.throws(() => askWhichFees(cash), /Nothing was checked: the visitor named no lender credit/);
  assert.throws(() => askWhichFees(cash), /Cash to close is a total, not a fee or a credit/);
  assert.throws(() => askWhichFees(cash), /estimated and final amount of each/);
  for (const text of ["My credit report fee is fine, but cash", "My credit-report fee is fine, but cash", "I have good credit, so why did my cash", "After the credit pull my cash"]) {
    stubMessages([`${text} to close went from $20,000 to $24,000.`]);
    assert.throws(() => askWhichFees(cash), /named no lender credit/, text);
  }
  for (const text of ["My lender credited me $2,000, now only $1,500.", "My lender rebates dropped from $2,000 to $1,500."]) {
    stubMessages([text]);
    askWhichFees({ lender_credit_estimate: "2000", lender_credit_final: "1500" });
  }
  stubMessages(["The lender credit was $2,000 and is now $1,500."]);
  askWhichFees({ lender_credit_estimate: "2000", lender_credit_final: "1500" });
  stubMessages(["My credits fell from $2,000 to $1,500."]);
  askWhichFees({ lender_credit_estimate: "2000", lender_credit_final: "1500" });
  stubMessages(["My appraisal went from $500 to $650."]);
  for (const credit of ["0", "", "0.00", "$0.00"]) {
    askWhichFees({ lines: LINES, lender_credit_estimate: credit, lender_credit_final: credit });
  }
  askWhichFees({ lines: LINES });
});

test("a seller credit is refused by line name or when passed as a lender credit", () => {
  const seller = { lender_credit_estimate: "5000", lender_credit_final: "3000" };
  const line = (name) => ({ lines: [{ name, kind: "lender", estimate: "5000", final: "3000" }] });
  stubMessages(["My seller credit was $5,000 and is now $3,000."]);
  for (const name of ["Seller credit", "seller credits", "Seller concession", "seller contribution", "Seller's credit", "Credit from the seller", "Seller payment", "Seller-paid closing cost credit"]) {
    assert.throws(() => withoutSellerCredit(line(name)), /Nothing was checked\. Say: "A seller credit comes from the purchase contract/, name);
  }
  assert.throws(() => withoutSellerCredit(seller), /not covered by the lender's fee limits/);
  assert.throws(() => withoutSellerCredit(seller), /Compare it with your contract/);
  assert.throws(() => withoutSellerCredit(seller), /before closing, ask the settlement agent/);
  assert.throws(() => withoutSellerCredit(seller), /call the tool again with those alone/);
  for (const text of ["The seller agreed to pay $5,000, now $3,000.", "A credit from the seller went from $5,000 to $3,000.",
    "The seller is paying $5,000, now $3,000.", "My seller concession was $5,000 and is now $3,000.",
    "The seller is giving me a $5,000 credit but it shows $3,000.", "Did the lender cut my seller credit from $5,000 to $3,000?",
    "Did the lender cut my credit from the seller from $5,000 to $3,000?", "Did the lender cut the seller's $5,000.00 credit to $3,000?",
    "The seller cut my credit from $5,000 to $3,000.", "Credit (seller) $5,000, now $3,000.",
    "My lender pulled my credit report and my seller credit dropped from $5,000 to $3,000.",
    "My seller's closing cost credit fell from $5,000 to $3,000."]) {
    stubMessages([text]);
    assert.throws(() => withoutSellerCredit(seller), /purchase contract/, text);
  }
  stubMessages(["My lender credit was $2,000 and is now $1,500. My seller credit was $5,000 and is now $3,000."]);
  askWhichFees({ lender_credit_estimate: "2000", lender_credit_final: "1500" });
  assert.deepEqual(withoutSellerCredit({ lender_credit_estimate: "2000", lender_credit_final: "1500" }),
    { args: { lender_credit_estimate: "2000", lender_credit_final: "1500" }, note: "" });
  for (const text of ["The lender credits were $2,000 and are now $1,500.", "My credit was $2,000 and is now $1,500. The seller chose the title company.",
    "My credit went from $2,000 to $1,500. The seller agreed to pay for the home warranty.",
    "The seller agreed to pay for repairs, and the credit from the lender dropped from $2,000 to $1,500.",
    "The seller paid for the home warranty, and I got a $2,000 credit, now $1,500.",
    "My lender rebate went from $2,000 to $1,500. The seller paid for the inspection.",
    "The seller is paying for title. My bank promised a $2,000 credit, now $1,500."]) {
    stubMessages([text]);
    askWhichFees({ lender_credit_estimate: "2000", lender_credit_final: "1500" });
    assert.equal(withoutSellerCredit({ lender_credit_estimate: "2000", lender_credit_final: "1500" }).note, "", text);
  }
  stubMessages(["The seller chose the title company. The appraisal went from $500 to $650."]);
  askWhichFees({ lines: [{ name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" }] });
});

const SELLER_NOTE = "A seller credit comes from the purchase contract and is not covered by the lender's fee limits, so it was not checked. Compare it with your contract and, before closing, ask the settlement agent and your real estate agent if it differs.";
const SELLER_FEE = "Nothing was checked: a fee the seller was to pay but that is on the visitor's bill is that fee, not a seller credit. Call the tool again at once with the fee under its own name, what the Loan Estimate showed (0 if it was not there) and what is on the bill.";
const LENDER_PAID_NOTE = /lender paid part of the appraisal, so it was not checked/;

test("a seller credit is set aside when another fee or a lender credit is left", () => {
  const appraisal = { name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" };
  const sellerLine = { name: "Seller credit", kind: "lender", estimate: "3000", final: "3000" };
  const mixed = { lines: [sellerLine, appraisal] };
  stubMessages(["The seller is paying $3,000 of my closing costs. My appraisal went from $500 to $650."]);
  const setAside = withoutSellerCredit(mixed);
  assert.deepEqual(setAside.args, { lines: [appraisal] });
  assert.equal(setAside.note, SELLER_NOTE);
  const two = withoutSellerCredit({ lines: [sellerLine, { name: "Seller concession", kind: "lender", estimate: "1000", final: "500" }, appraisal] });
  assert.deepEqual(two.args.lines, [appraisal]);
  assert.equal(two.note, SELLER_NOTE);
  const credited = withoutSellerCredit({ ...mixed, lender_credit_estimate: "3000", lender_credit_final: "3000" });
  assert.deepEqual(credited.args, { lines: [appraisal] });
  assert.equal(credited.note, SELLER_NOTE);
  assert.throws(() => withoutSellerCredit({ lines: [{ name: "Seller-paid title insurance", kind: "no_shop", estimate: "0", final: "1400" }, appraisal] }), /under its own name/);
  const payment = { name: "Seller payment", kind: "lender", estimate: "0", final: "1400" };
  for (const [text, lines] of [
    ["My seller promised to pay my title insurance but it is on my bill, $1,400. The estimate said $0. My appraisal went from $500 to $650.", [payment, appraisal]],
    ["My lender pulled my credit report. My seller promised to pay my title insurance but it is on my bill, $1,400.", [payment]],
    ["The seller promised to pay my credit report fee, $75, but it is on my bill.", [{ ...payment, name: "Seller-paid credit report fee" }, appraisal]],
    ["The seller promised to pay my underwriting.", [{ ...payment, name: "Seller-paid underwriting" }, appraisal]]]) {
    stubMessages([text]);
    assert.throws(() => withoutSellerCredit({ lines }), /under its own name/, text);
  }
  stubMessages(["The seller promised to pay my title insurance, $1,400. The seller also gives me $3,000."]);
  assert.equal(withoutSellerCredit({ lines: [sellerLine, { ...payment, name: "Title insurance" }] }).note, SELLER_NOTE, "the fee is already there");
  for (const text of ["The seller is paying $3,000 of my closing costs. My appraisal went from $500 to $650.", "The seller agreed to cover $3,000 of my fees."]) {
    stubMessages([text]);
    assert.throws(() => withoutSellerCredit({ lines: [sellerLine] }), /purchase contract/, text);
  }
  const kept = { lines: [appraisal] };
  assert.deepEqual(withoutSellerCredit(kept), { args: kept, note: "" });
  stubMessages(["My seller credit was $5,000 and is now $3,000."]);
  assert.throws(() => withoutSellerCredit({ lines: [sellerLine] }), /Nothing was checked\. Say: "A seller credit comes from the purchase contract/);
  stubMessages(["The seller agreed to a $5,000 credit, now $3,000."]);
  assert.throws(() => withoutSellerCredit({ lender_credit_estimate: "5000", lender_credit_final: "3000" }),
    /Nothing was checked\. Say: "A seller credit comes from the purchase contract/);
  stubMessages(["My seller promised to pay my title insurance but it is on my bill, $1,400. The estimate said $0."]);
  assert.throws(() => withoutSellerCredit({ lines: [{ name: "Seller payment", kind: "lender", estimate: "0", final: "1400" }] }),
    (error) => error.message === `${SELLER_FEE} For a title or settlement fee, first ask who chose the company, unless they said.`);
  stubMessages(["My seller promised to pay my appraisal but it is on my bill, $650. The estimate said $500."]);
  assert.throws(() => withoutSellerCredit({ lines: [{ name: "Seller payment", kind: "lender", estimate: "500", final: "650" }] }),
    (error) => error.message === SELLER_FEE);
});

test("the bill check sets a seller credit aside and still checks the appraisal", async () => {
  const previousFetch = globalThis.fetch;
  stubMessages(["The seller is paying $3,000 of my closing costs. My appraisal went from $500 to $650."]);
  const appraisal = { name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" };
  const posted = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    posted.push(JSON.parse(init.body));
    return Response.json({ owed_minor: 15000, reasons: ["Checked."] });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const result = await registered[0].execute({
      lines: [{ name: "Seller credit", kind: "lender", estimate: "3000", final: "3000" }, appraisal],
    });
    assert.deepEqual(posted, [{ lines: [appraisal] }]);
    assert.equal(result.reasons.at(-1), SELLER_NOTE);
    posted.length = 0;
    stubMessages(["The seller is paying $3,000 of my closing costs. The lender paid $300 of my appraisal. It was $500 and is now $800. My recording fee went from $100 to $180."]);
    const both = await registered[0].execute({
      lines: [
        { name: "Seller credit", kind: "lender", estimate: "3000", final: "3000" },
        { name: "Appraisal", kind: "no_shop", estimate: "500", final: "800" },
        { name: "Recording fee", kind: "recording", estimate: "100", final: "180" },
      ],
    });
    assert.deepEqual(posted, [{ lines: [{ name: "Recording fee", kind: "recording", estimate: "100", final: "180" }] }]);
    assert.equal(both.reasons.at(-2), SELLER_NOTE);
    assert.match(both.reasons.at(-1), LENDER_PAID_NOTE);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("the bill check names set-aside lines in not_checked, and a plain check has no such field", async () => {
  const previousFetch = globalThis.fetch;
  stubMessages(["The seller is paying $3,000 of my closing costs. My appraisal went from $500 to $650."]);
  const appraisal = { name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    return Response.json({ owed_minor: 15000, reasons: ["Checked."] });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const mixed = await registered[0].execute({
      lines: [{ name: "Seller credit", kind: "lender", estimate: "3000", final: "3000" }, appraisal],
    });
    assert.deepEqual(mixed.not_checked, ["Seller credit"]);
    stubMessages(["My appraisal went from $500 to $650."]);
    const plain = await registered[0].execute({ lines: [appraisal] });
    assert.equal("not_checked" in plain, false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("the sort note leaves out set-aside lines, and is omitted when none were checked", async () => {
  const made = [];
  const node = () => ({
    children: [],
    append(...more) { this.children.push(...more); },
    setAttribute() {},
  });
  globalThis.document = { createElement: node, querySelectorAll: () => [] };
  let observe;
  globalThis.MutationObserver = class { constructor(callback) { observe = callback; } observe() {} };

  let receipt = { status: "succeeded", result: { owed_minor: 15000, not_checked: ["Seller credit"] } };
  let during = () => {};
  const engine = {
    actions: { execute: async () => [receipt] },
    resetHistory() {},
    runTurn: async () => { await during(); return {}; },
  };
  watchFigures(engine, "https://page.test", { querySelectorAll: () => [] });

  const show = async (text, sent) => {
    during = () => sent && engine.actions.execute(sent);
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
  const plan = (args) => [{
    entry: { base: "https://page.test", name: "check_closing_bill", inputSchema: SCHEMA },
    args,
  }];
  const sortText = (nodes) => nodes.map((n) => n.children?.[0]?.textContent || "").join(" ");
  const seller = { name: "Seller credit", kind: "lender", estimate: "3000", final: "3000" };
  const appraisal = { name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" };

  const mixed = await show("The check is done.", plan({ lines: [seller, appraisal] }));
  assert.match(sortText(mixed), /Appraisal: Required, could not shop/);
  assert.doesNotMatch(sortText(mixed), /Seller credit/);

  receipt = { status: "succeeded", result: { owed_minor: 0, not_checked: ["Seller credit"] } };
  assert.equal((await show("The check is done.", plan({ lines: [seller] }))).length, 0);
});

test("a line named as a total is refused, but a closing fee is not", () => {
  stubMessages(["My cash to close went from $20,000 to $24,000."]);
  for (const name of ["Cash to close", "TOTAL CLOSING COSTS", "closing costs", "Total loan costs", "loan costs",
    "Down payment", "loan amount", "Estimated cash to close", "Total closing costs (J)", "Cash needed to close", "Total other costs", "Monthly payment", "total cash to close"]) {
    assert.throws(() => askWhichFees({ lines: [{ name, kind: "lender", estimate: "20000", final: "24000" }] }),
      /is a total, not a fee/, name);
  }
  for (const name of ["Closing fee", "Settlement or closing fee", "Appraisal"]) {
    askWhichFees({ lines: [{ name, kind: "no_shop", estimate: "500", final: "650" }] });
  }
});

test("the total and credit guard does nothing when there is no document", () => {
  const previous = globalThis.document;
  delete globalThis.document;
  try {
    askWhichFees({ lender_credit_estimate: "20000", lender_credit_final: "24000",
      lines: [{ name: "Cash to close", kind: "lender", estimate: "20000", final: "24000" }] });
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("a recording fee or listed company that rose names the rise and why it is in the 10% group", () => {
  const recording = { name: "Recording fee", kind: "recording", estimate: "100", final: "180" };
  const listed = { name: "Survey", kind: "listed", estimate: "400", final: "420" };
  const recordingWhy = "Recording fee rose $80.00. Recording fees are in the 10% group by rule; the buyer does not shop for them.";
  const listedWhy = "Survey rose $20.00. It is in the 10% group because the buyer used an independent company from the lender's list.";
  const within = { reasons: ["First."], ten_percent_group: { over_minor: 0 } };
  const over = { reasons: ["First."], ten_percent_group: { over_minor: 9000 } };
  for (const result of [within, over]) {
    assert.deepEqual(withTenPercentReason(result, { lines: [recording] }).reasons, ["First.", recordingWhy]);
    assert.deepEqual(withTenPercentReason(result, { lines: [listed] }).reasons, ["First.", listedWhy]);
    assert.deepEqual(withTenPercentReason(result, { lines: [recording, listed] }).reasons, ["First.", recordingWhy, listedWhy]);
  }
  for (const line of [recording, listed]) {
    for (const other of [{ final: "100" }, { final: "90" }, { estimate: "0" }, { estimate: undefined }, { estimate: "" }]) {
      assert.deepEqual(withTenPercentReason({ reasons: [] }, { lines: [{ ...line, ...other }] }).reasons, []);
    }
  }
  const same = { reasons: [] };
  assert.equal(withTenPercentReason(same, { lines: [{ name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" }] }), same);
  assert.equal(withTenPercentReason({ owed_minor: 0 }, { lines: [recording] }).owed_minor, 0);
});

test("a transfer tax that rose names who may pay it, and other kinds or no rise add nothing", () => {
  const tax = { name: "Transfer tax", kind: "transfer_tax", estimate: "800", final: "950" };
  const why = "Who pays the transfer tax, buyer or seller, depends on the state and the purchase contract. If the contract says the seller pays it, ask the lender and the settlement agent why it is on your side of the bill.";
  assert.deepEqual(withTransferTaxReason({ reasons: ["First."] }, { lines: [tax] }).reasons, ["First.", why]);
  for (const other of [{ final: "800" }, { final: "700" }, { estimate: undefined }, { estimate: "" }]) {
    assert.deepEqual(withTransferTaxReason({ reasons: [] }, { lines: [{ ...tax, ...other }] }).reasons, []);
  }
  const same = { reasons: [] };
  assert.equal(withTransferTaxReason(same, { lines: [{ name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" }] }), same);
  assert.equal(withTransferTaxReason({ owed_minor: 0 }, { lines: [tax] }).owed_minor, 0);
});

test("the bill check names recording and listed rises whether the 10% group is over or within", async () => {
  const previousFetch = globalThis.fetch;
  stubMessages(["My recording fee went from $100 to $180 and my survey from the lender list went from $400 to $420."]);
  const lines = [
    { name: "Recording fee", kind: "recording", estimate: "100", final: "180" },
    { name: "Survey", kind: "listed", estimate: "400", final: "420" },
  ];
  const recordingWhy = "Recording fee rose $80.00. Recording fees are in the 10% group by rule; the buyer does not shop for them.";
  const listedWhy = "Survey rose $20.00. It is in the 10% group because the buyer used an independent company from the lender's list.";
  let group = { fees: ["Recording fee", "Survey"], estimate_total: "$500.00", final_total: "$600.00",
    limit: "$550.00", over: "$50.00", over_minor: 5000 };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    return Response.json({ owed_minor: group.over_minor, reasons: ["Checked."], ten_percent_group: group });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const over = await registered[0].execute({ lines });
    assert.deepEqual(over.reasons, ["Checked.", recordingWhy, listedWhy]);
    group = { ...group, final_total: "$540.00", over: "$0.00", over_minor: 0 };
    const within = await registered[0].execute({ lines });
    assert.equal(within.reasons[1], recordingWhy);
    assert.equal(within.reasons[2], listedWhy);
    assert.match(within.reasons.join(" "), /below the \$550\.00 limit/);
    assert.equal(within.reasons.at(-1), "There is no letter to send, because these figures show nothing still owed.");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("a 10% group within its limit names the room left in whole cents", () => {
  const within = {
    reasons: ["First."],
    ten_percent_group: {
      fees: ["Title insurance", "Recording"],
      estimate_total: "$1,100.00", final_total: "$1,200.00", limit: "$1,210.00", over: "$0.00", over_minor: 0,
    },
  };
  assert.deepEqual(withRoomLeftReason(within).reasons, ["First.",
    "The fees that may rise 10% together (Title insurance, Recording) total $1,200.00, $10.00 below the $1,210.00 limit."]);
  const over = { reasons: [], ten_percent_group: { ...within.ten_percent_group, final_total: "$1,300.00", over: "$90.00", over_minor: 9000 } };
  assert.equal(withRoomLeftReason(over), over);
  const none = { reasons: [] };
  assert.equal(withRoomLeftReason(none), none);
  const cents = { reasons: [], ten_percent_group: { fees: ["Recording"], estimate_total: "$1,100.00",
    final_total: "$1,200.50", limit: "$1,210.00", over: "$0.00", over_minor: 0 } };
  assert.match(withRoomLeftReason(cents).reasons[0], /total \$1,200\.50, \$9\.50 below the \$1,210\.00 limit/);
});

test("the bill check refuses guessed credits and adds the 10% room left", async () => {
  const previousFetch = globalThis.fetch;
  stubMessages(["My cash to close went from $20,000 to $24,000. Can I get that back?"]);
  const posted = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    posted.push(JSON.parse(init.body));
    return Response.json({
      owed_minor: 0, reasons: [],
      ten_percent_group: { fees: ["Recording"], estimate_total: "$1,100.00", final_total: "$1,200.00",
        limit: "$1,210.00", over: "$0.00", over_minor: 0 },
    });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    await assert.rejects(() => registered[0].execute({ lender_credit_estimate: "20000", lender_credit_final: "24000" }),
      /named no lender credit/);
    assert.deepEqual(posted, []);
    stubMessages(["My recording fee went from $1,100 to $1,200."]);
    const result = await registered[0].execute({ lines: [{ name: "Recording", kind: "recording", estimate: "1100", final: "1200" }] });
    assert.match(result.reasons.join(" "), /total \$1,200\.00, \$10\.00 below the \$1,210\.00 limit/);
    assert.equal(result.reasons.at(-1), "There is no letter to send, because these figures show nothing still owed.");
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("the closing day check follows the visitor's words on what was sent and what was corrected", () => {
  stubMessages(["I received my Closing Disclosure on January 6. Can we close January 9?"]);
  assert.deepEqual(asVisitorSaid({ arrived: "January 6", closing: "January 9", changed: "unknown" }),
    { arrived: "January 6", sent: undefined, closing: "January 9", changed: undefined });
  stubMessages(["My APR went up and they sent a new Closing Disclosure on January 5. Can we close January 8?"]);
  assert.deepEqual(asVisitorSaid({ arrived: "January 5", closing: "January 8", changed: "apr" }),
    { arrived: undefined, sent: "January 5", closing: "January 8", changed: "apr" });
  assert.equal(asVisitorSaid({ sent: "January 5", changed: "unknown" }).changed, "apr");
  for (const text of ["They emailed it and I got it on Tuesday.", "They changed it. I have the new form since Tuesday."]) {
    stubMessages([text]);
    assert.equal(asVisitorSaid({ arrived: "Tuesday" }).arrived, "Tuesday", text);
  }
});

test("have, had and get are not receipt when negated or used as auxiliaries", () => {
  const emailed = { arrived: "January 6", closing: "January 11" };
  for (const text of [
    "They emailed the closing disclosure on Wednesday January 6. I have not opened it. Closing is Monday January 11. Is that ok?",
    "They emailed it Wednesday. I haven't seen it. Closing Monday.",
    "They emailed it Wednesday. We have not received it. Closing Monday.",
    "They emailed it Wednesday. I never got it. Closing Monday.",
    "They emailed it Wednesday. Do I have to wait? Closing Monday.",
    "They emailed it Wednesday. Can I get it sooner? Closing Monday.",
    "They emailed it Wednesday. When will I get it? Closing Monday.",
  ]) {
    stubMessages([text]);
    assert.deepEqual(asVisitorSaid(emailed), { arrived: undefined, sent: "January 6", closing: "January 11", changed: undefined }, text);
  }
  for (const text of ["They emailed it Monday. I have it.", "They emailed it Monday. I had it on Monday.",
    "They emailed it Monday. I got it Monday.", "They emailed it Monday. We received it.",
    "They emailed Monday, I got it Tuesday."]) {
    stubMessages([text]);
    assert.equal(asVisitorSaid({ arrived: "Tuesday" }).arrived, "Tuesday", text);
  }
});

test("upfront mortgage insurance and funding fees are not filed with homeowner's insurance", () => {
  const line = (name, kind) => ({ lines: [{ name, kind, estimate: "3000", final: "3500" }] });
  for (const name of ["Upfront Mortgage Insurance", "UFMIP", "FHA MIP", "VA funding fee", "USDA guarantee fee"]) {
    assert.throws(() => notPrepaid(line(name, "prepaid")), /again at once with kind no_shop/, name);
    notPrepaid(line(name, "no_shop"));
  }
  for (const name of ["Homeowner's insurance", "Mortgage insurance escrow", "Mortgage insurance premium (2 months)"]) notPrepaid(line(name, "prepaid"));
});

test("a recording fee is not filed as a service the buyer could shop for", () => {
  const line = (name, kind) => ({ lines: [{ name, kind, estimate: "60", final: "120" }] });
  for (const name of ["County recording fee", "Recording fee", "Recordation fee", "Deed recording"]) {
    assert.throws(() => notRecording(line(name, "no_shop")), /what the county charges.*kind recording/, name);
    notRecording(line(name, "recording"));
  }
  for (const name of ["Recording tax", "Stamp tax", "Recording service", "E-recording fee", "Electronic recording fee", "Transfer tax"]) {
    notRecording(line(name, "no_shop"));
  }
});

test("a rule question that holds amounts or an APR wait is sent to the check that answers it", () => {
  stubMessages(["My title insurance went from $900 to $1,300. Is there a limit?"]);
  assert.throws(() => explainRule({ topic: "fee_limits" }), /website_check_closing_bill.*who chose the company/);
  assert.match(explainRule({ topic: "fee_limits" }).answer, /may rise 10% together/, "the second call in one message gets the rule");
  stubMessages(["My recording fee went from $100 to $180. Where do I complain?"]);
  assert.throws(() => explainRule({ topic: "complaint" }), (error) => !/who chose/.test(error.message));
  stubMessages(["My recording fee went from $100 to $180. Where do I complain now?"]);
  assert.throws(() => explainRule({ topic: "complaint" }), /website_check_closing_bill.*consumerfinance\.gov\/complaint/);
  assert.match(explainRule({ topic: "complaint" }).answer, /consumerfinance/);
  stubMessages(["My APR changed on the new Closing Disclosure. Do I have to wait again?"]);
  assert.throws(() => explainRule({ topic: "interest_rate" }), /website_check_closing_date/);
  stubMessages(["My new Loan Estimate shows a higher interest rate and APR. Is that allowed?"]);
  assert.match(explainRule({ topic: "interest_rate" }).answer, /locked/);
  stubMessages(["My appraisal went from $500 to $650.", "Which fees can go up?"]);
  assert.match(explainRule({ topic: "fee_limits" }).answer, /may rise 10% together/);
  stubMessages(["My interest rate went up. Is that allowed?"]);
  assert.match(explainRule({ topic: "interest_rate" }).answer, /locked/);
});

test("a fee the lender paid part of goes to the check page, and other fees are still checked", () => {
  const line = (name, more = {}) => ({ lines: [{ name, kind: "no_shop", estimate: "500", final: "800", ...more }] });
  const live = "The lender paid $300 of my appraisal. It was $500 and is now $800.";
  const refused = (messages, args = line("Appraisal")) => { stubMessages(messages); assert.throws(() => withoutLenderPaid(args), /\/check\/.*Lender paid/, messages.at(-1)); };
  const passes = (messages, args = line("Appraisal")) => { stubMessages(messages); assert.deepEqual(withoutLenderPaid(args), { args, note: "" }, messages.at(-1)); };
  for (const messages of [[live], [live, "$800 is the whole price."], ["The lender paid $300 of my appraisal.", "It was $500 and is now $800."],
    ["The lender paid $300. My appraisal was $500 and is now $800."], ["My appraisal went from $500 to $800, with $300 paid by the lender."],
    ["The lender agreed to pay $300 of my appraisal. It was $500, now $800."], ["The lender's paying part of my appraisal, $500 before and $800 now."],
    ["The lender contributed $300 toward my appraisal. It was $500, now $800."]]) refused(messages);
  refused([live], line("Appraisal fee", { final: "500", lender_paid: "300" }));
  refused([live], line(undefined));
  passes([live, "My recording fee went from $100 to $180."], line("Recording fee"));
  for (const text of ["The lender credit was $2,000 and is now $1,500.", "I paid the lender $300. The appraisal was $500 and is now $800.",
    "The lender paid nothing. The appraisal was $500 and is now $800.", "The lender paid $0 of my appraisal. It was $500 and is now $800.",
    "The lender paid no part of my appraisal. It was $500, now $800.", "The lender says the appraisal of $500 is now $650."]) passes([text]);
  passes([]);
  for (const [text, name] of [["My appraisal went from $500 to $700. The lender paid $200 of the fee.", "Appraisal"],
    ["My appraisal went from $500 to $700, and the lender paid 200 toward it.", "Appraisal"], ["My PMI went from $500 to $700, and the lender paid $200 of the PMI.", "PMI"],
    ["The lender paid for the appraisal. It was $500 and is now $800.", "Appraisal"]]) refused([text], line(name));
  const two = { lines: [line("Appraisal").lines[0], line("Credit report").lines[0]] };
  refused(["My appraisal went from $500 to $700, and the lender paid $200 of the appraisal. My credit report went from $30 to $80, and the lender paid $50 of the credit report."], two);
  refused(["The lender paid $200 of my appraisal, $500 before and $700 now.", "The lender paid $50 of my credit report, $30 before and $80 now."], two);
  // The other fee in the same message is checked, and the result says why one is missing.
  const both = { lines: [line("Appraisal").lines[0], { name: "Recording fee", kind: "recording", estimate: "100", final: "180" }] };
  for (const text of ["The lender paid $300 of my appraisal, which was $500 and is now $800. My recording fee went from $100 to $180.",
    "My recording fee went from $100 to $180. The lender paid $300 of my appraisal. It was $500 and is now $800."]) {
    stubMessages([text]);
    const { args, note } = withoutLenderPaid(both);
    assert.deepEqual(args.lines.map((item) => item.name), ["Recording fee"], text);
    assert.match(note, /lender paid part of the appraisal, so it was not checked/);
    const credited = withoutLenderPaid({ ...both, lender_credit_estimate: "2000", lender_credit_final: "1700" });
    assert.deepEqual(Object.keys(credited.args), ["lines"], "the credit alone would look $300 short");
    assert.match(credited.note, /lender credit was not checked either/);
  }
});

test("a lender credit tied to one named fee goes to the check page, and other fees are still checked", () => {
  const appraisal = { name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" };
  const recording = { name: "Recording fee", kind: "recording", estimate: "100", final: "180" };
  const report = { name: "Credit report", kind: "no_shop", estimate: "50", final: "50" };
  const only = { lines: [appraisal] };
  const beside = { lines: [appraisal, recording] };
  const refused = (text, args = only) => {
    stubMessages([text]);
    assert.throws(() => withoutLenderPaid(args), /\/check\/.*Lender paid/, text);
  };
  const setAside = (text, args = beside) => {
    stubMessages([text]);
    const { args: next, note } = withoutLenderPaid(args);
    assert.deepEqual(next.lines.map((item) => item.name), ["Recording fee"], text);
    assert.match(note, /lender paid part of the appraisal, so it was not checked/);
  };
  const passes = (text, args = only) => {
    stubMessages([text]);
    assert.deepEqual(withoutLenderPaid(args), { args, note: "" }, text);
  };
  const tied = [
    "My final bill shows a lender credit of $150 for my appraisal. The appraisal went from $500 to $650.",
    "lender credit of $150 for my appraisal",
    "the lender gave me a $150 credit toward the appraisal",
    "the lender credited me $150 for the appraisal",
    "a $150 lender credit against the appraisal fee",
    "a $150 lender credit towards the appraisal",
    "a $150 lender credit on the appraisal",
    "a $150 lender credit to cover the appraisal",
    "I got a $150 lender credit for the appraisal and my appraisal went from $500 to $650.",
    "I got a $150 lender credit for my appraisal, do I still get a refund?",
    "My lender gave me a $150 credit for my appraisal and my credit report went from $30 to $50.",
    "I got a $150 lender credit for my appraisal, and a $500 seller credit for closing costs.",
    "I got a $150 credit from my lender for the appraisal.",
  ];
  for (const text of tied) {
    refused(text);
    setAside(text);
    setAside(`${/[.?!]$/.test(text) ? text : `${text}.`} My recording fee went from $100 to $180.`);
  }
  const left = [
    "a $150 lender credit that says cure for increase above legal limits",
    "a $150 lender credit that says cure for increase above legal limits. The appraisal went from $500 to $650.",
    "my lender charged $50 for my credit report",
    "my lender charged $50 for my credit report. The appraisal went from $500 to $650.",
    "my lender credit for closing costs went from $2,000 to $1,500. My appraisal went from $500 to $650.",
    "a $150 seller credit for my appraisal. The appraisal went from $500 to $650.",
    "My lender credit on the final bill is $1,500 instead of $2,000 and my appraisal went from $500 to $650.",
    "My lender credit for closing costs dropped, and my appraisal went from $500 to $650.",
    "My lender credit on the final bill is $1,500, and I paid $650 for my appraisal.",
    "My estimate for the appraisal was $500, but my lender credit dropped.",
    "I got no lender credit for my appraisal. My appraisal went from $500 to $650.",
    "My lender credit for my appraisal is $0.", "My lender credit for my appraisal went from $150 to $0.",
  ];
  for (const text of left) {
    passes(text);
    passes(text, beside);
    passes(`${/[.?!]$/.test(text) ? text : `${text}.`} My recording fee went from $100 to $180.`, beside);
  }
  passes("my lender charged $50 for my credit report", { lines: [report] });
  passes("my lender charged $50 for my credit report. My recording fee went from $100 to $180.", { lines: [report, recording] });
  refused("My lender credit for the appraisal and recording fee is $150.", beside);
  const dropped = {
    lines: [appraisal],
    lender_credit_estimate: "2000",
    lender_credit_final: "1500",
  };
  passes("my lender credit for closing costs went from $2,000 to $1,500. My appraisal went from $500 to $650.", dropped);
  passes("my lender credit for closing costs went from $2,000 to $1,500. My appraisal went from $500 to $650. My recording fee went from $100 to $180.",
    { ...dropped, lines: [appraisal, recording] });
});

test("an after-closing question that holds two amounts is sent to the bill check first", () => {
  stubMessages(["I already closed. The appraisal went from $500 to $650. Is it too late?"]);
  assert.throws(() => explainRule({ topic: "after_closing" }), /website_check_closing_bill.*It is not too late to ask/);
  assert.match(explainRule({ topic: "after_closing" }).answer, /60 days after closing/, "the second call in one message gets the rule");
  stubMessages(["I already closed, is it too late?"]);
  assert.match(explainRule({ topic: "after_closing" }).answer, /12 CFR 1026\.19\(f\)\(2\)\(v\)/);
});

test("a title fee sent without its name is still asked about", () => {
  const unnamed = { lines: [{ kind: "optional", estimate: "900", final: "1300" }] };
  stubMessages(["My title insurance went from $900 to $1,300. Is there a limit?"]);
  assert.throws(() => askWhoChose(unnamed), /lender's list/);
  stubMessages(["My home warranty went from $900 to $1,300."]);
  askWhoChose(unnamed);
});

const LENDER_NOTE = "The lender's reason and any revised Loan Estimate were not checked here, so this does not say whether the change was allowed. If it was, and the revised estimate was sent in time, usually within 3 business days of the lender learning of it or locking the rate, the limit counts from the revised amount and there may be no refund. Ask the lender what changed, when it learned of it, and for a copy of the revised estimate.";

test("a cited lender reason or revised estimate leaves a possible refund conditional", () => {
  const refund = {
    answer: "Possible refund of $200.00.",
    owed: "$200.00",
    owed_minor: 20000,
    reasons: ["Appraisal went from $500.00 to $700.00, $200.00 above the no-increase limit."],
  };
  const revised = "My lender sent a revised Loan Estimate two weeks ago with the appraisal at $700. The first one said $500 and the bill says $700.";
  const circumstance = "The lender says the underwriting fee went up because of a changed circumstance, $995 to $1,390";
  stubMessages([revised]);
  assert.deepEqual(withLenderReason(refund), {
    ...refund,
    answer: "Possible refund of $200.00 if the lender's change was not allowed or not sent on time.",
    reasons: [...refund.reasons, LENDER_NOTE],
  });
  stubMessages([circumstance]);
  const underwriting = { ...refund, answer: "Possible refund of $395.00.", owed: "$395.00", owed_minor: 39500,
    reasons: ["Underwriting went from $995.00 to $1,390.00, $395.00 above the no-increase limit."] };
  assert.equal(withLenderReason(underwriting).answer,
    "Possible refund of $395.00 if the lender's change was not allowed or not sent on time.");
  assert.equal(withLenderReason(underwriting).reasons.at(-1), LENDER_NOTE);
  const rounding = { ...refund, answer: "Possible refund of $200.00. That is small enough to be rounding on the Loan Estimate: ask for the unrounded figures first." };
  stubMessages(["They sent a new LE after a rate lock."]);
  assert.equal(withLenderReason(rounding).answer,
    "Possible refund of $200.00 if the lender's change was not allowed or not sent on time. That is small enough to be rounding on the Loan Estimate: ask for the unrounded figures first.");
  for (const text of ["They never sent a revised Loan Estimate. The appraisal was $500 and is now $700.",
    "There was no changed circumstance. The appraisal was $500 and is now $700.",
    "The bill is $700 without a new Loan Estimate. The estimate said $500.",
    "They didn't send a revised Loan Estimate. The appraisal was $500 and is now $700.",
    "They haven't sent a revised Loan Estimate.", "There wasn't a revised Loan Estimate.", "They never issued a revised Loan Estimate.",
    "I've never seen a revised Loan Estimate.", "I didn't lock my rate.", "I have not been given a revised Loan Estimate.", "There was no rate lock.",
    "My lender said nothing, so I'm asking because the appraisal went from $500 to $700."]) {
    stubMessages([text]);
    assert.equal(withLenderReason(refund), refund, text);
  }
  stubMessages(["My appraisal went from $500 to $700."]);
  assert.equal(withLenderReason(refund), refund);
  for (const text of ["My points went from $500 to $700 because I locked my rate.", "They sent a revised le. It was $500 and is now $700.",
    "The lender never told me why but sent a new Loan Estimate. $500, now $700.",
    "No change of circumstances, they just sent a revised Loan Estimate.", "No revised Loan Estimate, we just locked in my rate.",
    "They didn't send a revised Loan Estimate until the day before closing.", "They sent a revised estimate yesterday.",
    "My rate was locked and the fee went up.", "I locked in a 6.5% rate.",
    "The lender's loan officer said it went up because my credit score dropped.",
    "The appraisal came back low so they ordered a second one, another $550. It was not on my estimate.",
    "The appraisal came in too low.",
    "The house appraised for less than the price.",
    "The house appraised low.",
    "There was a low appraisal.",
    "They ordered a second appraisal.",
    "They needed another appraisal.",
    "They needed a new appraisal."]) {
    stubMessages([text]);
    assert.match(withLenderReason(refund).answer, /if the lender's change was not allowed/, text);
  }
  for (const text of ["The appraisal fee was low on the estimate.",
    "The appraisal went from $500 to $650.",
    "I paid for the appraisal."]) {
    stubMessages([text]);
    assert.equal(withLenderReason(refund), refund, text);
  }
  const none = { answer: "No fee limit is exceeded by the figures entered.", owed_minor: 0, reasons: [] };
  stubMessages([revised]);
  assert.equal(withLenderReason(none), none);
  const previous = globalThis.document;
  delete globalThis.document;
  try {
    assert.equal(withLenderReason(refund), refund);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

const BUYER_NOTE = "A change you asked for, such as a lower rate or a different loan amount, can raise the limit for the fees it raised. It counts only if the lender sent you the revised figures in time, usually within 3 business days of learning what you wanted changed, on a revised Loan Estimate or, close to closing, on the Closing Disclosure. Other fees keep their old limit. Ask the lender which fees your change raised and for a copy of the revised figures.";

test("a change the buyer asked for leaves a possible refund conditional, unless a lender reason is also named", () => {
  const refund = {
    answer: "Possible refund of $600.00.",
    owed: "$600.00",
    owed_minor: 60000,
    reasons: ["Points went from $2,000.00 to $2,600.00, $600.00 above the no-increase limit."],
  };
  stubMessages(["points went from 2000 to 2600 because we lowered the rate", "We asked for the lower rate ourselves."]);
  assert.deepEqual(withLenderReason(refund), {
    ...refund,
    answer: "Possible refund of $600.00, unless a change you asked for raised these fees and the lender sent revised figures in time.",
    reasons: [...refund.reasons, BUYER_NOTE],
  });
  stubMessages(["The lender sent a revised Loan Estimate.", "We asked for the lower rate ourselves."]);
  assert.deepEqual(withLenderReason(refund), {
    ...refund,
    answer: "Possible refund of $600.00 if the lender's change was not allowed or not sent on time.",
    reasons: [...refund.reasons, LENDER_NOTE, BUYER_NOTE],
  });
  for (const [text, hit] of [
    ["because we lowered the rate", true],
    ["We asked for the lower rate ourselves.", true],
    ["I asked for a bigger loan", true],
    ["I requested a lower interest rate", true],
    ["we decided to buy down the rate", true],
    ["I switched to a 15-year loan", true],
    ["we changed our down payment", true],
    ["I increased the loan amount", true],
    ["we wanted to close later so they moved the date at our request", true],
    ["I asked for a lower fee", false],
    ["I asked the lender why the rate changed", false],
    ["we never asked for a lower rate", false],
    ["I didn't change anything", false],
    ["we did not ask for a different loan", false],
    ["the lender changed the rate", false],
    ["Can I ask for a lower rate?", false],
    ["Should we switch to a 15-year loan?", false],
    ["I changed my mind about the survey", false],
    ["We asked for a refund", false],
    ["We asked the lender for a lower rate", true],
    ["My husband and I chose a lower rate", true],
    ["we put more down", true],
    ["Points rose since we bought down the rate", true],
    ["I asked to change the loan amount", true],
    ["We asked to delay the closing", true],
    ["I noticed the fee increased at closing", false],
    ["I see my points were raised at closing", false],
    ["We decided to close on Tuesday", false],
    ["I asked for a copy of the loan papers", false],
    ["I wanted to ask about my loan", false],
    ["I requested a refund at closing", false],
    ["I asked for the loan papers", false],
    ["We raised this with the loan officer", false],
    ["I asked about the rate", false],
    ["I asked for an explanation of why the rate went up", false],
    ["Should I have asked for a lower rate?", false],
    ["We changed our address before closing", false],
    ["My rate increased", false],
    ["I asked them for a copy showing the rate", false],
    ["We have a 30-year loan", false],
    ["I've asked for a lower rate", true],
    ["We've changed our down payment", true],
    ["I asked them to lower the rate", true],
    ["We asked the lender to increase the loan amount", true],
    ["We already asked for a lower rate", true],
    ["I opted for a lower rate", true],
    ["I decided to put less down", true],
    ["We switched from a conventional loan to an FHA loan", true],
    ["We asked to change the closing date", true],
    ["I asked to reschedule the closing", true],
    ["The rate was lowered at our request", true],
    ["I asked for an accurate Loan Estimate", false],
    ["I requested a separate itemized bill", false],
    ["We switched to a separate title company", false],
    ["I asked for a lower property tax rate", false],
    ["I asked for a 1-year home warranty", false],
    ["I asked for the reason my rate went up", false],
    ["I asked for confirmation of the loan amount", false],
    ["I asked the lender for help with my rate", false],
    ["I changed lenders and kept my rate", false],
    ["We changed nothing on the loan amount", false],
    ["We put less than 20% down", false],
    ["I borrowed more from my parents to close", false],
    ["We asked to move the closing call to 3pm", false],
    ["I don't think we changed the loan amount", false],
    ["Would I have asked for a lower rate?", false],
    ["The loan was not changed at my request", false],
    ["The closing disclosure was emailed at my request", false],
    ["I asked for a rate-sheet", false],
    ["The appraiser came at my request", false],
  ]) {
    stubMessages([text]);
    if (hit) {
      assert.equal(withLenderReason(refund).answer,
        "Possible refund of $600.00, unless a change you asked for raised these fees and the lender sent revised figures in time.", text);
      assert.equal(withLenderReason(refund).reasons.at(-1), BUYER_NOTE, text);
    } else {
      assert.equal(withLenderReason(refund), refund, text);
    }
  }
  const none = { answer: "No fee limit is exceeded by the figures entered.", owed_minor: 0, reasons: [] };
  stubMessages(["We asked for the lower rate ourselves."]);
  assert.equal(withLenderReason(none), none);
  stubMessages([]);
  assert.equal(withLenderReason(refund), refund);
});

test("the bill check keeps a possible refund conditional when the visitor cites a lender reason", async () => {
  const previousFetch = globalThis.fetch;
  const lines = [{ name: "Appraisal", kind: "no_shop", estimate: "500", final: "700" }];
  const body = {
    answer: "Possible refund of $200.00.",
    owed: "$200.00",
    owed_minor: 20000,
    reasons: ["Appraisal went from $500.00 to $700.00, $200.00 above the no-increase limit."],
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    return Response.json(body);
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    stubMessages(["My lender sent a revised Loan Estimate two weeks ago with the appraisal at $700. The first one said $500 and the bill says $700."]);
    const cited = await registered[0].execute({ lines });
    assert.equal(cited.answer, "Possible refund of $200.00 if the lender's change was not allowed or not sent on time.");
    assert.equal(cited.reasons.at(-1), LENDER_NOTE);
    stubMessages(["The lender says the underwriting fee went up because of a changed circumstance, $995 to $1,390"]);
    const said = await registered[0].execute({ lines: [{ name: "Underwriting", kind: "lender", estimate: "995", final: "1390" }] });
    assert.match(said.answer, /if the lender's change was not allowed or not sent on time/);
    stubMessages(["My appraisal went from $500 to $700."]);
    const plain = await registered[0].execute({ lines });
    assert.equal(plain.answer, "Possible refund of $200.00.");
    assert.deepEqual(plain.reasons, body.reasons);
    stubMessages(["They never sent a revised Loan Estimate. The appraisal was $500 and is now $700."]);
    const denied = await registered[0].execute({ lines });
    assert.equal(denied.answer, "Possible refund of $200.00.");
    assert.deepEqual(denied.reasons, body.reasons);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("a mortgage broker fee is not asked who chose the company", () => {
  const line = (name, kind = "own_choice") => ({ lines: [{ name, kind, estimate: "500", final: "800" }] });
  stubMessages(["My broker fee went from $500 to $800."]);
  for (const name of ["broker fee", "Broker fee", "mortgage broker fee", "Mortgage broker fee", "mortgage broker's fee"]) {
    askWhoChose(line(name));
    askWhoChose(line(name, "listed"));
  }
  stubMessages(["My real estate broker commission went from $5,000 to $6,000."]);
  assert.throws(() => askWhoChose(line("real estate broker commission")), /who chose the company/);
  stubMessages(["My title fee was $800 and is now $1,200."]);
  assert.throws(() => askWhoChose(line("Title fee", "no_shop")), /who chose the company/);
});

test("a mortgage broker fee is never filed as a fee without a limit", () => {
  const line = (name, kind) => ({ lines: [{ name, kind, estimate: "3000", final: "3600" }] });
  stubMessages(["My broker fee went from $3,000 to $3,600."]);
  for (const kind of ["own_choice", "optional", "listed"]) assert.throws(() => notOwnBroker(line("Broker fee", kind)), /kind affiliate/);
  for (const kind of ["affiliate", "lender"]) notOwnBroker(line("Mortgage broker fee", kind));
  for (const message of ["My real estate broker fee went from $3,000 to $3,600.", "My buyer's broker fee went from $3,000 to $3,600."]) {
    stubMessages([message]);
    notOwnBroker(line("Broker fee", "optional"));
    assert.throws(() => notOwnBroker(line("Mortgage broker fee", "optional")), /kind affiliate/);
  }
  stubMessages(["My real estate broker fee went up.", "My broker fee went from $3,000 to $3,600."]);
  assert.throws(() => notOwnBroker(line("Broker fee", "optional")), /kind affiliate/);
  stubMessages(["My mortgage broker fee went from $3,000 to $3,600. My agent's commission fell."]);
  assert.throws(() => notOwnBroker(line("Broker fee", "optional")), /kind affiliate/);
  stubMessages(["My mortgage broker's commission went from $2,000 to $2,500."]);
  assert.throws(() => notOwnBroker(line("Broker commission", "optional")), /kind affiliate/);
  for (const message of ["My real estate commission went from $10,000 to $12,000.",
    "My mortgage broker said my real estate broker fee went from $10,000 to $12,000.",
    "My commission went from $2,000 to $2,500.", "My broker commission went from $2,000 to $2,500."]) {
    stubMessages([message]);
    notOwnBroker(line("Broker fee", "optional"));
    notOwnBroker(line("Broker commission", "optional"));
  }
});

test("a company the lender made the visitor use is an answer to who chose it", () => {
  const args = { lines: [{ name: "Title courier fee", kind: "no_shop", estimate: "0", final: "125" }] };
  for (const said of ["the lender made me use", "I had to use that", "my lender insisted on"]) {
    stubMessages([`They added a $125 courier fee from the title company ${said}.`]);
    askWhoChose(args);
  }
  for (const said of [".", ". Do I have to use them?", ". I didn't have to use them.", ". I had to use my savings."]) {
    stubMessages([`They added a $125 courier fee from the title company${said}`]);
    assert.throws(() => askWhoChose(args), /who chose the company/, said);
  }
  stubMessages(["They added a $125 courier fee from the title company. The lender made me use them."]);
  askWhoChose(args);
  for (const said of ["The lender never told me to use their title company.",
    "I don't know if I have to use their title company.",
    "The lender never told me to use them.",
    "I don't know if I had to use them."]) {
    stubMessages([`They added a $125 courier fee from the title company. ${said}`]);
    assert.throws(() => askWhoChose(args), /who chose the company/, said);
  }
});

test("only the visitor's own HELOC or reverse mortgage stops the fee check", () => {
  for (const said of ["My loan is a HELOC and the origination fee went from $500 to $900.", "The closing costs on my HELOC rose.",
    "I'm refinancing into a HELOC and the fee rose.", "We closed on our home equity line last week.", "I paid $900 for my HELOC appraisal.", "I am paying HELOC closing costs.",
    "I'm getting a HELOC to pay off credit cards.", "I'm taking out a reverse mortgage to pay off my existing mortgage.", "I'm getting a HELOC to replace my roof.", "I'm paying my HELOC lender $500 more than the estimate.",
    "I'm refinancing my old HELOC into a new HELOC.", "I'm getting a new HELOC to pay off my old HELOC.",
    "My reverse mortgage origination fee went up."]) {
    stubMessages([said]);
    assert.equal(otherLoan(), "own", said);
  }
  for (const said of ["I'm paying my HELOC off with this loan.", "This refinances my HELOC.", "I'm refinancing out of a HELOC into a fixed-rate loan.",
    "I'm refinancing my mortgage and my HELOC into one loan.", "Is this a HELOC? No, it's a home equity loan.", "My HELOC is being paid off.", "I'm not getting a HELOC, I'm getting a home equity loan.", "I don't have a HELOC, it's a home equity loan.", "It's a home equity loan, not a HELOC.",
    "The payoff of my HELOC is $20,000.", "My appraisal went from $500 to $650.", "My home equity loan origination fee went up.",
    "I'm not getting a new HELOC.", "I'm not taking out a new HELOC.", "I'm never getting a HELOC."]) {
    stubMessages([said]);
    assert.notEqual(otherLoan(), "own", said);
  }
  stubMessages(["My loan is a HELOC.", "Now my purchase loan: the appraisal went from $500 to $650."]);
  assert.equal(otherLoan(), "");
});

test("a deal is read from ordinary wording, and can be taken back", () => {
  for (const said of ["We bought our $300,000 home with cash.", "I'm buying a rental property and it won't be my primary home.", "I'm paying all cash.", "I paid cash for my house.", "I paid all cash for the condo.",
    "It's a rental property. I'll live there for less than 14 days a year.", "It's a rental property. I won't live there more than 14 days a year.",
    "I'll live in my rental property for 10 days a year.", "I live in Texas and I'm buying a rental property in Florida.",
    "It's a rental property, it isn't my primary home.", "I'm buying a rental property and I'll live there 10 days a year.",
    "I'm buying a rental property, not a cash purchase.", "It's a commercial mortgage, not a rental.", "It's a mobile home and I lease the lot: a leased lot.",
    "It is not my primary residence, it is an investment property.", "I am renting the house out.", "We are buying a business-purpose loan building: a commercial building.",
    "I'm selling my rental property and buying another rental property.", "I live in a rental, and I'm buying a rental property.",
    "It's not a cash purchase — actually I'm paying all cash.",
    "I'm buying a 3-unit building.", "I'm buying a four family house.", "I'm purchasing a triplex.", "I'm buying a fourplex and I'll live in one of the units.",
    "I'm buying a 6-unit rental property and I'll live in one unit.", "I'm buying a rental property, not a DSCR loan."]) {
    stubMessages([said]);
    assert.equal(otherDeal(), true, said);
  }
  for (const said of ["I live in a rental home now and I'm buying my first house.", "It's a rental property but I'll live in one of the units.",
    "I paid the home inspection in cash.", "This isn't a business loan.", "This isn't going to be a cash purchase.",
    "It's a rental property, but I plan to live there. Closing is in 10 days.", "I'm not paying all cash for the house.", "I'm not renting it out.",
    "My mobile home is not in a park.", "I sold my investment property to buy this.",
    "I'm not getting a business loan.", "I'm not getting a DSCR loan.", "I'm not taking out a commercial loan.", "I'm not refinancing a rental property.",
    "A house for my family of four.", "I'm not buying a triplex.", "I'm buying a duplex, not a fourplex.", "I live in a triplex and I'm buying a house.", "I'm buying a condo in a 3-unit building.", "I'm buying a duplex.", "I'm refinancing a 3-unit building."]) {
    stubMessages([said]);
    assert.equal(otherDeal(), false, said);
  }
  stubMessages(["I'm a cash buyer.", "Sorry, I'm getting a mortgage. The appraisal went from $500 to $650."]);
  assert.equal(otherDeal(), false);
  stubMessages(["I paid cash for my house.", "Right, I don't have a mortgage."]);
  assert.equal(otherDeal(), true);
  stubMessages(["I'm buying a mobile home.", "There's no land, it's on a rented lot."]);
  assert.equal(otherDeal(), true);
  for (const said of ["Actually we're going to live there.", "Yes, more than 14 days.", "I'll stay there 20 days a year."]) {
    stubMessages(["It's a rental property.", said]);
    assert.equal(otherDeal(), false, said);
  }
  for (const said of ["I had no cash left for closing.", "It's a conventional loan, the appraisal went from $500 to $700.", "I won't live there."]) {
    stubMessages(["It's a rental property.", said]);
    assert.equal(otherDeal(), true, said);
  }
});

test("a sample case is not read for a visitor's own bill", () => {
  stubMessages(["My origination fee went from $1,500 to $2,100.", "Actually I will live there."]);
  assert.throws(() => notSampleCase(), /made up.*website_check_closing_bill/);
  for (const said of [["In my case, origination went from $1,000 to $1,500."], ["For example, my title fee jumped from $800 to $1,200."],
    ["Show me a sample case.", "Check mine: origination went from $1,000 to $1,500."],
    ["My lender quoted $1,200, worst case $1,500."], ["In the case of my loan, the origination fee is $1,200."]]) {
    stubMessages(said);
    assert.throws(() => notSampleCase(), /made up/, said.at(-1));
  }
  for (const said of [["Why is SYN-DEMO-0001 on hold?"], ["Which cases are held?"], ["My fee went from $500 to $650.", "Now show me a sample case."], ["What is on hold?"], ["Why is SYN-DEMO-0001 on hold?", "Why is it $615?"]]) {
    stubMessages(said);
    notSampleCase();
  }
});

test("a case reply says in words what the lender still owes", () => {
  const status = (shortfall) => ({ data: { cure_credit_minor: 0, blocking_reasons: [{ rule_id: "TRID_CURE", message: `Required tolerance cure 61500; recorded credit 0; shortfall ${shortfall}` }] } });
  assert.match(withOwed(status(61500)).owed_to_buyer, /still owes the buyer \$615\.00/);
  assert.match(withOwed({ data: { amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 11500 } } }).owed_to_buyer, /\$115\.00/);
  for (const reply of [status(0), { data: { amounts: { trid_cure_shortfall_minor: 0 } } }, { data: { blocking_reasons: [] } }, {}, null]) {
    assert.equal(withOwed(reply), reply);
  }
});

test("someone about to sign is told that signing first does not stop a refund", () => {
  const result = { owed_minor: 40000, answer: "Possible refund of $400.00.", reasons: ["Over the limit."] };
  for (const said of [["I close tomorrow and my underwriting fee jumped from $700 to $1,100. Should I sign?"], ["My fee went from $700 to $1,100.", "What if I already signed?"]]) {
    stubMessages(said);
    assert.match(withSigningReason(result).reasons.at(-1), /does not stop a refund.*60 days after closing/);
    assert.equal(withSigningReason({ ...result, owed_minor: 0 }).reasons.length, 1);
  }
  stubMessages(["My closing costs: underwriting went from $700 to $1,100."]);
  assert.equal(withSigningReason(result), result);
});

test("a closing date is worked out only for someone who asked about one", async () => {
  const registered = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ items: [] });
  try {
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
  } finally {
    globalThis.fetch = previousFetch;
  }
  const dated = registered.find((d) => d.name === "check_closing_date");
  stubMessages(["What is still missing on SYN-DEMO-0002, and what does the insurance company have to send?"]);
  await assert.rejects(() => dated.execute({ sent: "Thursday" }), /did not ask about a closing date/);
  stubMessages(["My Closing Disclosure came on Monday.", "And Friday?"]);
  assert.match((await dated.execute({ arrived: "Monday" })).answer, /Thursday at the earliest/);
  stubMessages([]);
  assert.match((await dated.execute({ arrived: "Monday" })).answer, /Thursday at the earliest/);
});

test("an emailed form with no sign of receipt is counted from the day it was sent", async () => {
  const registered = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ items: [] });
  try {
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
  } finally {
    globalThis.fetch = previousFetch;
  }
  const dated = registered.find((d) => d.name === "check_closing_date");
  stubMessages(["They emailed the closing disclosure on Wednesday January 6. I have not opened it. Closing is Monday January 11. Is that ok?"]);
  const result = await dated.execute({ arrived: "January 6, 2027", closing: "January 11, 2027" });
  assert.equal(result.in_time, false);
  assert.match(result.answer, /too soon/);
  assert.match(result.answer, /mailed or emailed on Wednesday, January 6, 2027/);
});

test("waiving the wait, refinance payout timing, and two receipt days use the fixed answers", async () => {
  const registered = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ items: [] });
  try {
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
  } finally {
    globalThis.fetch = previousFetch;
  }
  const dated = registered.find((d) => d.name === "check_closing_date");
  const wait = explainClosingRule({ topic: "closing_wait" });
  const cancel = explainClosingRule({ topic: "cancel_after_signing" });
  for (const text of ["Can I waive the three days?", "Is there a waiver?", "Can we skip the wait?", "Can I sign away the three days?"]) {
    stubMessages([text]);
    assert.deepEqual(await dated.execute({ arrived: "Monday", closing: "Thursday" }), wait, text);
  }
  for (const text of ["When do I get my money after a refinance?", "When do I get the funds after a cash-out?",
    "When do I get my cash after a refinance?", "When do I get the proceeds after a refinance?"]) {
    stubMessages([text]);
    assert.deepEqual(await dated.execute({}), cancel, text);
  }
  stubMessages(["When do I get my refund after a refinance?"]);
  await assert.rejects(() => dated.execute({ arrived: "Monday" }), /did not ask about a closing date/);
  stubMessages(["I got it Friday and my wife got it Saturday. Can we close Wednesday?"]);
  const both = await dated.execute({ arrived: "Friday", closing: "Wednesday" });
  assert.match(both.answer, / If this is a refinance of the home you live in, count from the later day\. If you are buying, the earlier day counts\.$/);
  stubMessages(["I got it Friday. Can we close Wednesday?"]);
  const one = await dated.execute({ arrived: "Friday", closing: "Wednesday" });
  assert.doesNotMatch(one.answer, /count from the later day/);
  stubMessages(["I got it January 6 and my wife got it January 7. Can we close January 12?"]);
  const dates = await dated.execute({ arrived: "January 6, 2027", closing: "January 12, 2027" });
  assert.match(dates.answer, /count from the later day/);
});

const ESCROW_DEPOSIT = explainClosingRule({ topic: "escrow_deposit" }).answer;

test("an escrow deposit with one amount and no estimate is the cushion rule, not a bill check", async () => {
  const previousFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    fetches += 1;
    return Response.json({ owed_minor: 0, reasons: [] });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const bill = registered.find((d) => d.name === "check_closing_bill");
    const prepaid = { lines: [{ name: "Escrow deposit", kind: "prepaid", estimate: "2400", final: "2400" }] };
    const rule = `Nothing was checked. Say: ${ESCROW_DEPOSIT}`;
    for (const said of [
      "My escrow account needs a $2,400 deposit at closing. Is that too much?",
      "My impound account needs a $2,400 deposit at closing. Is that too much?",
      "Is my escrow deposit of $2,400 too high?",
      "The impound deposit is $2400. Is that too much?",
      "My escrow deposit was $2,400. Is that too much?",
      "Is a $3,200 escrow deposit more than allowed?",
      "My lender is setting up an escrow account with a $3,200 deposit. Is that too much?",
      "I got a Closing Disclosure from my lender with a $3,200 escrow deposit. Is that allowed?",
      "My lender wants a $3,200 escrow deposit on my new home. Is that too much?",
      "Is a $3,200 initial escrow payment at closing too high?",
      "On my $400,000 house, is a $3,200 escrow deposit too high?",
      "Is a 3,200 dollar escrow deposit too high?",
    ]) {
      stubMessages([said]);
      await assert.rejects(() => bill.execute(prepaid), (error) => error.message === rule, said);
      assert.equal(fetches, 0, said);
    }
    for (const [said, args] of [
      ["My escrow deposit went from $2,000 to $3,600", { lines: [{ name: "Escrow deposit", kind: "prepaid", estimate: "2000", final: "3600" }] }],
      ["My escrow deposit went from $2,000 to $3,600. Is that legal?", { lines: [{ name: "Escrow deposit", kind: "prepaid", estimate: "2000", final: "3600" }] }],
      ["My escrow account needs a $2,400 deposit at closing. Is that too much?", { lines: [{ name: "Escrow deposit", kind: "prepaid", estimate: "2400", final: "2400" }, { name: "Homeowner's insurance", kind: "prepaid", estimate: "1200", final: "1200" }] }],
      ["My escrow account needs a $2,400 deposit at closing. Is that too much?", { lines: [{ name: "Escrow deposit", kind: "property_tax", estimate: "2400", final: "2400" }] }],
      ["The estimate showed an escrow deposit of $2,400. Is that too much?", prepaid],
      ["My escrow deposit is $2,400 higher on the CD than on the LE. Is that allowed?", prepaid],
      ["My escrow deposit wasn't listed on the LE and now it's $2,400. Is that allowed?", { lines: [{ name: "Escrow deposit", kind: "prepaid", estimate: "0", final: "2400" }] }],
      ["On the LE the escrow deposit is 2000, on the CD it is $2,800. Is that ok?", prepaid],
      ["My escrow deposit jumped to $2,400. Is that legal?", prepaid],
      ["My escrow deposit is up. It is $2,400.", prepaid],
      ["My escrow deposit increased to $2,400.", prepaid],
      ["My escrow deposit is more than $2,400?", prepaid],
      ["The escrow deposit is not on the form. They want $2,400.", prepaid],
      ["There is a new escrow deposit of $2,400.", prepaid],
      ["My escrow fee is $2,400. Is that too much?", prepaid],
      ["My origination fee is $2,400.", { lines: [{ name: "Origination fee", kind: "lender", estimate: "2400", final: "2400" }] }],
    ]) {
      stubMessages([said]);
      const before = fetches;
      await bill.execute(args);
      assert.equal(fetches, before + 1, said);
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("an escrow deposit is not an escrow company, so nobody is asked who chose it", () => {
  const args = (name) => ({ lines: [{ name, kind: "prepaid", estimate: "2000", final: "3600" }] });
  stubMessages(["My escrow deposit went from $2,000 to $3,600. Is that legal?"]);
  askWhoChose(args("Escrow deposit"));
  askWhoChose(args("Initial escrow payment"));
  askWhoChose(args("Escrow impound"));
  stubMessages(["My escrow fee went from $2,000 to $3,600."]);
  assert.throws(() => askWhoChose(args("Escrow fee")), /who chose the company/);
});

test("an amount the visitor typed without a dollar sign is theirs, not made up", () => {
  const asked = (answer, question) => checkFigures(answer, new Map(), question);
  assert.deepEqual(asked("The appraisal stayed at $550 and origination was $1,200.", "appraisal 550 to 550, origination 1,200 to 1,450").missing, []);
  assert.deepEqual(asked("You are owed $2,027, $650 or $123.", "I close in 2027, rate 6.650%, form 12/123").missing.length, 3);
});

test("a VA termite inspection filed as optional is asked about once", () => {
  const line = (kind = "optional", name = "Termite inspection") => ({ lines: [{ name, kind, estimate: "75", final: "150" }] });
  const asked = "I have a VA loan. The termite inspection went from $75 to $150.";
  stubMessages([asked]);
  assert.throws(() => askWhoRequired(line()), /Nothing was checked.*lender require the inspection.*choose the company/);
  for (const name of ["Pest inspection", "Wood-destroying insect inspection"]) {
    assert.throws(() => askWhoRequired(line("optional", name)), /Nothing was checked/, name);
  }
  for (const loan of ["It is a VA mortgage.", "My loan is a VA.", "The VA funding fee is the same.", "We have a veteran's loan.", "It's a VA home loan."]) {
    stubMessages([`${loan} The termite inspection went from $75 to $150.`]);
    assert.throws(() => askWhoRequired(line()), /Nothing was checked/, loan);
  }
  stubMessages(["The termite inspection went from $75 to $150."]);
  askWhoRequired(line());
  stubMessages([asked, "no"]);
  askWhoRequired(line());
  stubMessages([asked, "I don't know"]);
  askWhoRequired(line());
  stubMessages([asked, "the lender did"]);
  askWhoRequired(line());
  stubMessages(["I have a VA loan. The lender required the termite inspection. It went from $75 to $150."]);
  askWhoRequired(line());
  stubMessages(["I have a VA loan. I ordered the termite inspection myself. It went from $75 to $150."]);
  askWhoRequired(line());
  for (const answer of ["I don't know, the bill just says $150.", "No, I just paid $150 for peace of mind.", "No, and the termite one was $160, not $150."]) {
    stubMessages([asked, answer]);
    askWhoRequired(line());
  }
  stubMessages([asked, "No.", "Also my appraisal went from $500 to $600."]);
  askWhoRequired(line());
  stubMessages(["I have a VA loan. The termite inspection wasn't required. It went from $75 to $150."]);
  askWhoRequired(line());
  stubMessages(["It's a VA refi.", "Inspection for termites went from $75 to $150."]);
  assert.throws(() => askWhoRequired(line()), /Nothing was checked/);
  stubMessages([asked]);
  askWhoRequired(line("no_shop"));
  stubMessages(["The house is in Richmond, VA. The termite inspection went from $75 to $150."]);
  askWhoRequired(line());
});

test("a service that is part of the loan is not accepted as optional", () => {
  const line = (name, kind = "optional") => ({ lines: [{ name, kind, estimate: "0", final: "300" }] });
  stubMessages(["They added a $300 courier fee that was not on the Loan Estimate."]);
  for (const name of ["Courier fee", "Condo underwriting fee", "Second appraisal", "Flood certification", "Processing fee", "Rate lock extension"]) {
    assert.throws(() => notOptional(line(name)), /not an optional service.*kind lender.*kind no_shop/, name);
  }
  for (const name of ["Home warranty", "HOA transfer fee", "HOA application fee", "Real estate commission", "Home inspection", "Flood insurance", "Wire fee"]) notOptional(line(name));
  notOptional(line("Courier fee", "no_shop"));
  for (const text of ["I paid $300 for an appraisal the lender did not require.", "The appraisal wasn't required, I wanted it.", "The appraisal was optional."]) {
    stubMessages([text]);
    notOptional(line("Appraisal"));
  }
  for (const text of ["My lender said the appraisal is not optional.", "The owner's policy is optional, right? My appraisal was added."]) {
    stubMessages([text]);
    assert.throws(() => notOptional(line("Appraisal")), /not an optional service/, text);
  }
});

const OTHER_LOANS = explainClosingRule({ topic: "other_loans" }).answer;

test("a HELOC or reverse mortgage is outside the fee-limit check", async () => {
  const heloc = "My loan is a HELOC and the origination fee went from $500 to $900.";
  stubMessages([heloc]);
  assert.equal(otherLoan(), "own");
  for (const text of ["My reverse mortgage origination fee went from $500 to $900.",
    "This is a HECM and the origination fee went from $500 to $900.",
    "My home equity line of credit origination fee went from $500 to $900."]) {
    stubMessages([text]);
    assert.equal(otherLoan(), "own", text);
  }
  for (const text of ["I am paying off my HELOC with this loan and the origination fee went from $500 to $900.",
    "my home equity loan origination fee went from $500 to $900",
    "This is not a HELOC. The origination fee went from $500 to $900.",
    "No HELOC. The origination fee went from $500 to $900.",
    "Pay off my HELOC. The origination fee went from $500 to $900.",
    "My first mortgage origination fee went from $500 to $900.",
    "My FHA loan origination fee went from $500 to $900.",
    "My refinance origination fee went from $500 to $900."]) {
    stubMessages([text]);
    assert.notEqual(otherLoan(), "own", text);
  }
  stubMessages(["My loan is a HELOC.", "The origination fee went from $500 to $900."]);
  assert.equal(otherLoan(), "own", "the last message that names a loan type still counts");
  stubMessages(["My loan is a HELOC.", "Actually it is a home equity loan."]);
  assert.equal(otherLoan(), "");

  const previousFetch = globalThis.fetch;
  let fetches = 0;
  let body;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    fetches += 1;
    body = JSON.parse(options.body);
    return Response.json({ owed_minor: 0, reasons: [] });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const bill = registered.find((d) => d.name === "check_closing_bill");
    const ruled = registered.find((d) => d.name === "explain_closing_rule");
    const args = { lines: [{ name: "Origination fee", kind: "lender", estimate: "500", final: "900" }] };
    stubMessages([heloc]);
    await assert.rejects(() => bill.execute(args), (error) => error.message === `Nothing was checked. Say: ${OTHER_LOANS}`);
    assert.equal(fetches, 0);
    stubMessages(["My reverse mortgage origination fee went from $500 to $900."]);
    await assert.rejects(() => bill.execute(args), /do not cover a home equity line of credit/);
    stubMessages(["I am paying off my HELOC with this loan and the origination fee went from $500 to $900."]);
    await bill.execute({ ...args, transaction_type: "heloc" });
    assert.equal(body.transaction_type, "closed_end");
    stubMessages(["my home equity loan origination fee went from $500 to $900"]);
    await bill.execute(args);
    stubMessages(["Which fees can go up on a HELOC?"]);
    assert.equal((await ruled.execute({ topic: "fee_limits" })).answer, OTHER_LOANS);
    stubMessages(["Which fees can go up on a reverse mortgage?"]);
    assert.equal((await ruled.execute({ topic: "fee_limits" })).answer, OTHER_LOANS);
    stubMessages(["Which fees can go up?"]);
    assert.match((await ruled.execute({ topic: "fee_limits" })).answer, /may rise 10% together/);
    stubMessages(["I am paying off my HELOC with this loan. Which fees can go up?"]);
    assert.match((await ruled.execute({ topic: "fee_limits" })).answer, /may rise 10% together/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

const OTHER_DEALS = explainClosingRule({ topic: "other_deals" }).answer;

test("a cash purchase, rental, business loan or mobile home without land is outside the fee-limit check", async () => {
  for (const said of [
    "I am buying a rental property as an investment and the origination fee went from $1,500 to $2,100.",
    "The loan is for a mobile home in a park, no land. The origination fee went from $800 to $1,100.",
    "I am buying the house in cash. The title company fee I had to use went from $900 to $1,200.",
    "I am paying for the home with cash.",
    "This is a cash purchase.",
    "I am a cash buyer.",
    "This is a business loan.",
    "This is a commercial mortgage.",
    "The loan is on a commercial property.",
    "This is an investment property.",
    "This is a DSCR loan.",
    "I will rent it out.",
    "The loan is for a manufactured home without land.",
    "The loan is for a trailer home on a rented lot.",
    "The loan is for a mobile home on a leased lot.",
  ]) {
    stubMessages([said]);
    assert.equal(otherDeal(), true, said);
  }
  for (const said of [
    "Cash to close went from $12,000 to $13,000.",
    "This is a cash-out refinance.",
    "I paid the appraisal in cash.",
    "I don't have cash.",
    "The lender has 3 business days.",
    "This is not a rental.",
    "I'm selling my rental property.",
    "I'm moving out of my rental.",
    "The loan is for a mobile home with land.",
    "The loan is for a mobile home.",
    "My origination fee went from $500 to $900.",
  ]) {
    stubMessages([said]);
    assert.equal(otherDeal(), false, said);
  }
  stubMessages(["I am buying a rental property as an investment.", "I will live there."]);
  assert.equal(otherDeal(), false, "live-in correction in a second message");
  stubMessages(["I am buying a rental property as an investment.", "We'll live in it."]);
  assert.equal(otherDeal(), false);
  stubMessages(["I am buying a rental property as an investment.", "This is my primary home."]);
  assert.equal(otherDeal(), false);
  stubMessages(["I am buying the house in cash.", "I will live there."]);
  assert.equal(otherDeal(), true, "living in it does not change a cash purchase");
  stubMessages(["This is a business loan.", "I will live there."]);
  assert.equal(otherDeal(), true, "living in it does not change a business loan");
  stubMessages(["The loan is for a mobile home in a park, no land.", "I will live there."]);
  assert.equal(otherDeal(), true, "living in it does not change a mobile home without land");

  const previousFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    fetches += 1;
    return Response.json({ owed_minor: 0, reasons: [] });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const bill = registered.find((d) => d.name === "check_closing_bill");
    const ruled = registered.find((d) => d.name === "explain_closing_rule");
    const args = { lines: [{ name: "Origination fee", kind: "lender", estimate: "1500", final: "2100" }] };
    stubMessages(["I am buying a rental property as an investment and the origination fee went from $1,500 to $2,100."]);
    await assert.rejects(() => bill.execute(args), (error) => error.message === `Nothing was checked. Say: ${OTHER_DEALS}`);
    assert.equal(fetches, 0);
    stubMessages(["The loan is for a mobile home in a park, no land. The origination fee went from $800 to $1,100."]);
    await assert.rejects(() => bill.execute({ lines: [{ name: "Origination fee", kind: "lender", estimate: "800", final: "1100" }] }),
      (error) => error.message === `Nothing was checked. Say: ${OTHER_DEALS}`);
    assert.equal(fetches, 0);
    stubMessages(["I am buying the house in cash. The title company fee I had to use went from $900 to $1,200."]);
    await assert.rejects(() => bill.execute({ lines: [{ name: "Title company fee", kind: "no_shop", estimate: "900", final: "1200" }] }),
      (error) => error.message === `Nothing was checked. Say: ${OTHER_DEALS}` && !/who chose the company/.test(error.message));
    assert.equal(fetches, 0);
    stubMessages(["Which fees can go up on a cash purchase?"]);
    assert.equal((await ruled.execute({ topic: "fee_limits" })).answer, OTHER_DEALS);
    stubMessages(["I am buying a rental property as an investment.", "I will live there. Which fees can go up?"]);
    assert.match((await ruled.execute({ topic: "fee_limits" })).answer, /may rise 10% together/);
    stubMessages(["My origination fee went from $500 to $900."]);
    await bill.execute({ lines: [{ name: "Origination fee", kind: "lender", estimate: "500", final: "900" }] });
    assert.equal(fetches, 1);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("recording taxes, stamps and services are not the county recording fee", () => {
  for (const name of ["Recordation taxes", "Recording stamps", "Recording services fee"]) {
    notRecording({ lines: [{ name, kind: "transfer_tax", estimate: "1", final: "2" }] });
  }
});

test("a broker line follows the fee the visitor named", () => {
  const line = (name) => ({ lines: [{ name, kind: "optional", estimate: "1", final: "2" }] });
  stubMessages(["My mortgage broker fee went from $1,000 to $1,500, and my real estate commission went from $10,000 to $12,000."]);
  assert.throws(() => notOwnBroker(line("Broker fee")), /kind affiliate/);
  stubMessages(["My mortgage broker sent the form and the broker commission went from $10,000 to $12,000."]);
  notOwnBroker(line("Broker commission"));
  stubMessages(["My mortgage broker's fee went from $1,000 to $1,500, and my real estate broker commission went from $9,000 to $10,000."]);
  notOwnBroker(line("Broker commission"));
});

test("a paper nobody has sent names who has to send it, not the visitor", () => {
  const task = { kind: "INSURANCE_BINDER", state: "INVITED", assignee_name: "Harborline Insurance", submission_count: 0 };
  assert.deepEqual(withWaiting({ data: { tasks: [task] } }).waiting_for,
    ["Harborline Insurance was asked for the insurance binder and has not sent it yet. It has to come from Harborline Insurance. This is a made-up sample case, so the person asking in this chat has nothing to send or do."]);
  for (const tasks of [undefined, [], [{ ...task, submission_count: 1 }], [{ ...task, state: "CREATED" }], [{ ...task, state: "EXPIRED" }], [{ ...task, assignee_name: null }]]) {
    const reply = { data: { tasks } };
    assert.equal(withWaiting(reply), reply);
  }
});

const SELLER_PROMISE = "If the seller or builder agreed to pay a fee, that promise is in the purchase contract, not in the federal fee limits checked here. Show the contract to your real estate agent or the settlement company and ask them to move the fee to the seller's side, before closing if you can.";

test("a seller's promise to pay a named fee is a contract matter, including when nothing is owed", () => {
  for (const text of [
    "The seller agreed to pay my title insurance but it is on my side of the final bill now, $900. It was $0 on the estimate.",
    "Seller was supposed to cover the survey",
    "the sellers promised to pay our transfer tax",
    "The seller was going to pay the HOA transfer fee",
    "The seller was to pay for the survey",
    "The seller said they would cover the title insurance",
    "The seller had to pay the transfer tax",
    "The seller agreed to pay my title insurance, why is it on my side?",
    "The seller agreed in writing to cover the survey",
    "The seller's supposed to pay the title fee.",
    "The seller agreed in the purchase contract to pay the title fee.",
    "The seller has to pay the transfer tax",
    "The seller said they'll pay the title insurance",
    "My builder said he would pay all closing costs if I used his lender",
    "The seller agreed to pay the title insurance, which wasn't supposed to be on my side.",
  ]) {
    stubMessages([text]);
    assert.equal(sellerPromisedFee(), true, text);
  }
  for (const text of [
    "the seller paid $500 toward closing",
    "the seller did not agree to pay anything",
    "The seller was not going to pay the survey",
    "The seller never said they would pay the title insurance",
    "The seller was late to the survey",
    "The seller told me I would pay the transfer tax",
    "The seller refused, so I had to pay the survey",
    "The seller's agent agreed to pay the home warranty.",
    "The seller wouldn't pay, so we agreed to pay the transfer tax",
    "the seller's agent was supposed to call me about the survey",
    "Is the seller supposed to pay the transfer tax?",
  ]) {
    stubMessages([text]);
    assert.equal(sellerPromisedFee(), false, text);
  }
  const refund = { owed_minor: 90000, answer: "Possible refund of $900.00.", reasons: ["Title insurance was $0.00 and is now $900.00."] };
  const none = { owed_minor: 0, answer: "No fee limit is exceeded by the figures entered.", reasons: ["Checked."] };
  stubMessages(["The seller agreed to pay my title insurance but it is on my side of the final bill now, $900. It was $0 on the estimate."]);
  assert.deepEqual(withSellerPromiseReason(refund).reasons, [...refund.reasons, SELLER_PROMISE]);
  assert.deepEqual(withSellerPromiseReason(none).reasons, [...none.reasons, SELLER_PROMISE]);
  const withCredit = { ...none, reasons: [...none.reasons, SELLER_NOTE] };
  assert.deepEqual(withSellerPromiseReason(withCredit).reasons, [...withCredit.reasons, SELLER_PROMISE],
    "the credit note and the promised fee each help the buyer");
  stubMessages(["My title fee was $800 and is now $1,200."]);
  assert.equal(withSellerPromiseReason(refund), refund);
  const title = { lines: [{ name: "Title insurance", kind: "no_shop", estimate: "0", final: "900" }] };
  stubMessages(["The seller agreed to pay my title insurance but it is on my side of the final bill now, $900. It was $0 on the estimate."]);
  assert.throws(() => askWhoChose(title), (error) => /who chose the company/.test(error.message)
    && error.message.endsWith(`Also tell the visitor: "${SELLER_PROMISE}"`));
  stubMessages(["My title fee was $800 and is now $1,200."]);
  assert.throws(() => askWhoChose({ lines: [{ name: "Title fee", kind: "no_shop", estimate: "800", final: "1200" }] }),
    (error) => /who chose the company/.test(error.message) && !error.message.includes(SELLER_PROMISE));
  const previous = globalThis.document;
  delete globalThis.document;
  try {
    assert.equal(sellerPromisedFee(), false);
    assert.equal(withSellerPromiseReason(refund), refund);
    askWhoChose(title);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("a seller's promise is shown under an answer that does not mention the contract", async () => {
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

  said = ["The seller agreed to pay my title insurance but it is on my side of the final bill now, $900."];
  const asked = await show("Who chose the title company?");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].className, "figure-check");
  assert.equal(asked[0].role, "status");
  assert.equal(asked[0].children.length, 1);
  assert.equal(asked[0].children[0].textContent, SELLER_PROMISE);
  assert.equal(messages.scrollTop, 40);

  const told = await show("That promise is in the purchase Contract.");
  assert.equal(told.length, 0);

  said = [...said, "Thanks."];
  const later = await show("Ask me anything else.");
  assert.equal(later.length, 0);
});

test("an expired Loan Estimate leaves a possible refund conditional", () => {
  const refund = { answer: "Possible refund of $200.00.", owed_minor: 20000, reasons: ["Processing fee rose."] };
  for (const text of ["My Loan Estimate expired and now the processing fee is $700 instead of $500.", "They said the estimate had expired.", "After an expired LE, my origination fee rose."]) {
    stubMessages([text]);
    assert.match(withLenderReason(refund).answer, /if the lender's change was not allowed/, text);
  }
  stubMessages(["My Loan Estimate has not expired."]);
  assert.equal(withLenderReason(refund), refund);
});

test("a later Loan Estimate from the same lender leaves a possible refund conditional", () => {
  const refund = { answer: "Possible refund of $300.00.", owed_minor: 30000, reasons: ["Processing fee rose."] };
  for (const text of [
    "I got two loan estimates. The first said processing $500, the second said $800, and the final is $800.",
    "I got 2 LEs. Processing was $500, then $800.",
    "I have both loan estimates. The first processing fee was $500 and the later one was $800.",
    "They sent three loan estimates, and processing moved from $500 to $800.",
    "I got another loan estimate with processing at $800.",
    "They sent a corrected loan estimate. Processing is now $800.",
    "They reissued the loan estimate with processing at $800.",
    "The latest loan estimate shows processing at $800.",
    "I got two loan estimates. The second one said processing was $800.",
    "I have 2 LEs. The second one said $800.",
    "My lender reissued my Loan Estimate with a higher fee.",
    "They sent a 2nd LE with processing at $800.",
  ]) {
    stubMessages([text]);
    assert.match(withLenderReason(refund).answer, /if the lender's change was not allowed/, text);
    assert.equal(withLenderReason(refund).reasons.at(-1), LENDER_NOTE, text);
  }
  for (const text of [
    "I got two loan estimates from different lenders. The first said processing $500, the second said $800.",
    "I have two loan estimates, one from each of the two lenders I asked.",
    "I got two Loan Estimates from separate lenders.",
    "I compared loan estimates from two banks. One said $500 and one said $800.",
    "Another lender gave me a loan estimate with processing at $800.",
    "I only got one loan estimate. Processing went from $500 to $800.",
    "I never got another loan estimate. Processing went from $500 to $800.",
    "I never got two loan estimates. Processing went from $500 to $800.",
    "The second one said processing was $800.",
    "My appraisal went from $500 to $800.",
  ]) {
    stubMessages([text]);
    assert.equal(withLenderReason(refund), refund, text);
  }
});

test("a finding's sentence reaches the model in dollars, with the amount over the cap", () => {
  for (const [cents, dollars] of [
    ["Zero-tolerance increases total 49500 minor units", "Zero-tolerance increases total $495.00"],
    ["10% aggregate: actual 298000 vs cap 286000 minor units", "10% aggregate: actual $2,980.00 vs cap $2,860.00; $120.00 over the cap"],
    ["10% aggregate: actual 270000 vs cap 286000 minor units", "10% aggregate: actual $2,700.00 vs cap $2,860.00"],
    ["10% aggregate: actual 14000 vs cap 13580.6 minor units", "10% aggregate: actual $140.00 vs cap $135.81; $4.19 over the cap"],
    ["Required tolerance cure 61500; recorded credit 0; shortfall 61500", "Required tolerance cure $615.00; recorded credit $0.00; shortfall $615.00"],
    ["Disclosed finance charge 56268628 vs computed 56318128; understatement 49500", "Disclosed finance charge $562,686.28 vs computed $563,181.28; understatement $495.00"],
    ["Disclosed 7.1163% vs computed 7.1288% (|Δ| 0.0124643 pp; tolerance 0.125 pp)", "Disclosed 7.1163% vs computed 7.1288% (|Δ| 0.0124643 pp; tolerance 0.125 pp)"],
    ["12 CFR 1026.19(e)(3)", "12 CFR 1026.19(e)(3)"],
    ["Amounts are minor units, 12 CFR 1026.19, 12.5%, $615.00", "Amounts are minor units, 12 CFR 1026.19, 12.5%, $615.00"],
    ["10% aggregate: actual 14000 vs cap 13580.5 minor units", "10% aggregate: actual $140.00 vs cap $135.81; $4.19 over the cap"],
  ]) {
    assert.equal(withDollars({ data: { findings: [{ summary: cents }] } }).data.findings[0].summary, dollars);
  }
  assert.match(withDollars(withOwed({ data: { blocking_reasons: [{ rule_id: "TRID_CURE", message: "Required tolerance cure 61500; recorded credit 0; shortfall 61500" }] } })).owed_to_buyer, /\$615\.00/);
});

test("a tax on the loan or the sale is a transfer tax, which may not rise", () => {
  const line = (name, kind) => ({ lines: [{ name, kind, estimate: "0", final: "350" }] });
  for (const name of ["Mortgage registration tax", "Transfer tax", "Intangible tax", "Mortgage tax", "Doc stamps", "Documentary stamp tax", "Recordation tax", "Deed transfer tax"]) {
    for (const kind of ["prepaid", "property_tax", "recording", "optional"]) {
      assert.throws(() => notUnlimitedTax(line(name, kind)), /kind transfer_tax/, name);
    }
    notUnlimitedTax(line(name, "transfer_tax"));
  }
  for (const [name, kind] of [["Property tax", "property_tax"], ["County taxes", "prepaid"], ["Tax service fee", "no_shop"], ["Recording fee", "recording"], ["Mortgage insurance", "no_shop"], ["Mortgage tax credit certificate fee", "optional"], ["Recording and transfer tax", "recording"], ["Transfer tax service", "no_shop"]]) notUnlimitedTax(line(name, kind));
  notUnlimitedTax({});
});

test("a lender credit that grew may already repay the overcharge", () => {
  const refund = { answer: "Possible refund of $300.00. More.", owed_minor: 30000, reasons: ["Underwriting rose."] };
  const told = withCreditReason(refund, { lender_credit_estimate: "0", lender_credit_final: "300" });
  assert.equal(told.answer, "Possible refund of $300.00, unless the added lender credit of $300.00 was given to repay it. More.");
  assert.match(told.reasons.at(-1), /grew by \$300\.00.*above the legal limit/);
  assert.match(withCreditReason(refund, { lender_credit_estimate: "-100", lender_credit_final: "-$250.00" }).answer, /less any part of the added lender credit of \$150\.00/);
  for (const args of [{}, { lender_credit_final: "" }, { lender_credit_estimate: "300", lender_credit_final: "300" }, { lender_credit_estimate: "500", lender_credit_final: "200" },
    { lender_credit_final: "300", cure_in_credit: "300" }]) assert.equal(withCreditReason(refund, args), refund);
  const none = { answer: "No fee limit is exceeded.", owed_minor: 0, reasons: [] };
  assert.equal(withCreditReason(none, { lender_credit_final: "300" }), none);
});

const UNLOCKED_NOTE = "If your rate was not locked when you got the Loan Estimate, points and lender credits may change when it is locked. The lender must send the revised figures, on a revised Loan Estimate or, close to closing, on the Closing Disclosure, within 3 business days of the lock. Ask for the lock date and the revised figures. Fees that do not depend on the rate keep their old limit.";
const UNLOCKED_LEAD = "Possible refund of $1,400.00, unless your rate was locked after the Loan Estimate and the lender sent revised figures in time.";
const UNLOCKED_PART = "Possible refund of $1,400.00. The part for points or the lender credit may not be owed if your rate was locked after the Loan Estimate and the lender sent revised figures in time.";
const POINTS = { name: "Discount points", kind: "lender", estimate: "1000", final: "2400" };

test("an unlocked rate leaves a possible refund conditional when points rose or a lender credit shrank", () => {
  const refund = {
    answer: "Possible refund of $1,400.00.",
    owed: "$1,400.00",
    owed_minor: 140000,
    reasons: ["Discount points went from $1,000.00 to $2,400.00, $1,400.00 above the no-increase limit."],
    lender_credit_shortfall_minor: 0,
  };
  const args = { lines: [POINTS] };
  const told = (result = refund, lines = args) => withUnlockedReason(result, lines);
  for (const [text, hit] of [
    ["My rate was never locked. Now points went from $1,000 to $2,400.", true],
    ["The rate wasn't locked yet. Points went from $1,000 to $2,400.", true],
    ["We didn't lock the rate. Points went from $1,000 to $2,400.", true],
    ["We hadn't locked. Points went from $1,000 to $2,400.", true],
    ["We locked it a week after the estimate. Points went from $1,000 to $2,400.", true],
    ["I locked after I got the LE. Points went from $1,000 to $2,400.", true],
    ["The lender sent locked figures. Points went from $1,000 to $2,400.", false],
    ["I locked my rate after the Loan Estimate. Points went from $1,000 to $2,400.", true],
    ["The rate was floating. Points went from $1,000 to $2,400.", true],
    ["We were floating the rate. Points went from $1,000 to $2,400.", true],
    ["Unlocked rate. Points went from $1,000 to $2,400.", true],
    ["The rate was not locked. Points went from $1,000 to $2,400.", true],
    ["My rate is not locked in yet. Points went from $1,000 to $2,400.", true],
    ["We never locked in our rate. Points went from $1,000 to $2,400.", true],
    ["I haven't locked yet. Points went from $1,000 to $2,400.", true],
    ["We had not locked the interest rate. Points went from $1,000 to $2,400.", true],
    ["The lender didn't lock my rate until last week. Points went from $1,000 to $2,400.", true],
    ["We locked in our rate two weeks after the estimate. Points went from $1,000 to $2,400.", true],
    ["I floated the rate. Points went from $1,000 to $2,400.", true],
    ["We didn't lock it until last week. Points went from $1,000 to $2,400.", true],
    ["We locked after the LE. Points went from $1,000 to $2,400.", true],
    ["Rate lock: No. Points went from $1,000 to $2,400.", true],
    ["There was no rate lock. Points went from $1,000 to $2,400.", true],
    ["I didn't have a rate lock. Points went from $1,000 to $2,400.", true],
    ["The broker never locked my rate. Points went from $1,000 to $2,400.", true],
    ["The bank hadn't locked my rate. Points went from $1,000 to $2,400.", true],
    ["The loan officer didn't lock the rate. Points went from $1,000 to $2,400.", true],
    ["My rate wasnt locked. Points went from $1,000 to $2,400.", true],
    ["We didnt lock the rate. Points went from $1,000 to $2,400.", true],
    ["My rate floated. Points went from $1,000 to $2,400.", true],
    ["I did not lock the door. Points went from $1,000 to $2,400.", false],
    ["My rate has been locked since June. Points went from $1,000 to $2,400.", false],
    ["I did not get a rate sheet, it was locked. Points went from $1,000 to $2,400.", false],
    ["My rate was locked. Points went from $1,000 to $2,400.", false],
    ["I locked my rate before the estimate. Points went from $1,000 to $2,400.", false],
    ["Rate lock extension fee. Points went from $1,000 to $2,400.", false],
    ["Did they lock my rate? Points went from $1,000 to $2,400.", false],
    ["My door was never locked. Points went from $1,000 to $2,400.", false],
    ["I'm not floating the rate. Points went from $1,000 to $2,400.", false],
    ["We locked in the closing date after the Loan Estimate. Points went from $1,000 to $2,400.", false],
    ["We locked in the moving truck after the Loan Estimate. Points went from $1,000 to $2,400.", false],
    ["My rate was not locked at 6.5%, it was locked at 6.75%. Points went from $1,000 to $2,400.", false],
    ["No rate lock extension fee. Points went from $1,000 to $2,400.", false],
    ["No rate lock fee on the estimate. Points went from $1,000 to $2,400.", false],
  ]) {
    stubMessages([text]);
    if (hit) {
      assert.deepEqual(told(), { ...refund, answer: UNLOCKED_LEAD, reasons: [...refund.reasons, UNLOCKED_NOTE] }, text);
    } else {
      assert.equal(told(), refund, text);
    }
  }
  stubMessages(["My rate was never locked. Now points went from $1,000 to $2,400."]);
  assert.equal(told(refund, { lines: [{ name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" }] }), refund, "no points line");
  assert.equal(told(refund, { lines: [{ ...POINTS, final: "1000" }] }), refund, "points that did not rise");
  assert.equal(told(refund, { lines: [{ ...POINTS, final: "800" }] }), refund, "points that fell");
  const short = { ...refund, lender_credit_shortfall_minor: 50000, reasons: ["Lender credit short."] };
  assert.deepEqual(told(short, { lines: [{ name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" }] }),
    { ...short, answer: UNLOCKED_PART, reasons: [...short.reasons, UNLOCKED_NOTE] }, "a lender credit shortfall beside another rise");
  const creditOnly = { ...refund, lender_credit_shortfall_minor: 140000, reasons: ["Lender credit short."] };
  assert.deepEqual(told(creditOnly, { lines: [{ name: "Appraisal", kind: "no_shop", estimate: "500", final: "500" }] }),
    { ...creditOnly, answer: UNLOCKED_LEAD, reasons: [...creditOnly.reasons, UNLOCKED_NOTE] }, "only the lender credit is over");
  const mixed = {
    ...refund,
    answer: "Possible refund of $1,550.00.",
    owed: "$1,550.00",
    owed_minor: 155000,
    reasons: [...refund.reasons, "Appraisal went from $500.00 to $650.00, $150.00 above the no-increase limit."],
  };
  assert.deepEqual(told(mixed, { lines: [POINTS, { name: "Appraisal", kind: "no_shop", estimate: "500", final: "650" }] }),
    { ...mixed, answer: "Possible refund of $1,550.00. The part for points or the lender credit may not be owed if your rate was locked after the Loan Estimate and the lender sent revised figures in time.",
      reasons: [...mixed.reasons, UNLOCKED_NOTE] }, "points are not the only rise");
  assert.deepEqual(told({ ...refund, answer: "Possible refund of $1,400.00. That is small enough to be rounding on the Loan Estimate: ask for the unrounded figures first." }),
    { ...refund, answer: `${UNLOCKED_LEAD} That is small enough to be rounding on the Loan Estimate: ask for the unrounded figures first.`,
      reasons: [...refund.reasons, UNLOCKED_NOTE] });
  stubMessages(["I locked my rate after the Loan Estimate. Points went from $1,000 to $2,400."]);
  const lender = withLenderReason(refund);
  assert.equal(lender.answer, "Possible refund of $1,400.00 if the lender's change was not allowed or not sent on time.");
  assert.deepEqual(withUnlockedReason(lender, args), { ...lender, reasons: [...lender.reasons, UNLOCKED_NOTE] }, "both notes at once");
  const credit = withCreditReason(refund, { lender_credit_estimate: "0", lender_credit_final: "300" });
  assert.match(credit.answer, /less any part of the added lender credit/);
  assert.deepEqual(withUnlockedReason(credit, args), { ...credit, reasons: [...credit.reasons, UNLOCKED_NOTE] });
  const once = told();
  stubMessages(["My rate was never locked. Now points went from $1,000 to $2,400."]);
  assert.equal(withUnlockedReason(once, args).answer, UNLOCKED_LEAD, "the lead is never stacked twice");
  assert.equal(withUnlockedReason(once, args).reasons.filter((reason) => reason === UNLOCKED_NOTE).length, 1);
  const none = { answer: "No fee limit is exceeded by the figures entered.", owed_minor: 0, reasons: [] };
  assert.equal(told(none), none);
  stubMessages([]);
  assert.equal(told(), refund, "no visitor messages");
  const previous = globalThis.document;
  delete globalThis.document;
  try {
    assert.equal(told(), refund);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("REVISION and DENIED_REASON on the unlocked-rate sentences", () => {
  const refund = { answer: "Possible refund of $1,400.00.", owed_minor: 140000, reasons: ["Points rose."] };
  for (const [text, lender] of [
    ["My rate was never locked.", false],
    ["The rate wasn't locked yet.", false],
    ["We didn't lock the rate.", false],
    ["We hadn't locked.", false],
    ["I locked my rate after the Loan Estimate.", true],
    ["The rate was floating.", false],
    ["We were floating the rate.", false],
    ["Unlocked rate.", false],
    ["My rate was locked.", true],
    ["I locked my rate before the estimate.", true],
    ["Rate lock extension fee.", true],
    ["Did they lock my rate?", true],
    ["My door was never locked.", false],
  ]) {
    stubMessages([text]);
    if (lender) assert.match(withLenderReason(refund).answer, /if the lender's change was not allowed/, text);
    else assert.equal(withLenderReason(refund), refund, text);
  }
});

test("the bill check keeps a possible refund conditional when the rate was not locked", async () => {
  const previousFetch = globalThis.fetch;
  const lines = [POINTS];
  const body = {
    answer: "Possible refund of $1,400.00.",
    owed: "$1,400.00",
    owed_minor: 140000,
    reasons: ["Discount points went from $1,000.00 to $2,400.00, $1,400.00 above the no-increase limit."],
    lender_credit_shortfall_minor: 0,
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    return Response.json(body);
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    stubMessages(["My rate was never locked. Now points went from $1,000 to $2,400."]);
    const unlocked = await registered[0].execute({ lines });
    assert.equal(unlocked.answer, UNLOCKED_LEAD);
    assert.equal(unlocked.reasons.at(-1), UNLOCKED_NOTE);
    stubMessages(["I locked my rate after the Loan Estimate. Points went from $1,000 to $2,400."]);
    const both = await registered[0].execute({ lines });
    assert.equal(both.answer, "Possible refund of $1,400.00 if the lender's change was not allowed or not sent on time.");
    assert.equal(both.reasons.at(-2), LENDER_NOTE);
    assert.equal(both.reasons.at(-1), UNLOCKED_NOTE);
    stubMessages(["My rate was locked. Points went from $1,000 to $2,400."]);
    const locked = await registered[0].execute({ lines });
    assert.equal(locked.answer, "Possible refund of $1,400.00 if the lender's change was not allowed or not sent on time.");
    assert.equal(locked.reasons.includes(UNLOCKED_NOTE), false);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("a fee the visitor never saw before is not sent with its final amount as the estimate", () => {
  const condo = { name: "Condo questionnaire fee", kind: "optional", estimate: "350", final: "$350.00" };
  const told = (said, lines = [condo]) => { stubMessages([].concat(said)); return () => notSameAsNew({ lines }); };
  for (const said of [
    "I am buying a condo and the condo questionnaire fee is $350, never saw it before.",
    "The condo questionnaire fee of $350 was not on my estimate.",
    "There is a $350 condo questionnaire fee. It wasn't on the Loan Estimate.",
    "$350 condo questionnaire, a new charge",
    "They want $350 for a condo questionnaire. I had never seen this fee before.",
    "The condo questionnaire fee, $350, is missing from my estimate",
    ["The condo questionnaire fee is $350, never saw it before.", "It is the lender who asked for it."],
    "There was no condo questionnaire fee on my Loan Estimate. Now it is $350.",
    "The $350 condo questionnaire fee wasn't on my original Loan Estimate.",
    "The $350 condo questionnaire fee didn't show up until closing.",
    "They left the $350 condo questionnaire fee off my Loan Estimate.",
  ]) assert.throws(told(said), /its estimate is 0\. Call the tool again at once with estimate 0/, String(said));
  for (const said of [
    "The condo questionnaire fee is $350 on both forms.",
    "The $350 condo questionnaire fee didn't change from the Loan Estimate.",
    "The $350 condo questionnaire fee isn't a new fee, it was on the LE.",
    "Our house is brand new. Can you check my $350 condo questionnaire fee?",
    "The condo questionnaire fee is $350. I have not seen the Loan Estimate in a while.",
    "My condo questionnaire fee was $350 and stayed $350. Is that fine?",
    "I am buying a new condo and the questionnaire fee is $350, the same as on the estimate.",
    ["The condo questionnaire fee is $350, never saw it before.", "Sorry, it was on the estimate for $350."],
  ]) assert.doesNotThrow(told(said), String(said));
  assert.doesNotThrow(told("The condo questionnaire fee is $350, never saw it before.", [{ ...condo, estimate: "0" }]));
  const appraisal = { name: "Appraisal", kind: "no_shop", estimate: "500", final: "500" };
  const courier = { name: "Courier fee", kind: "lender", estimate: "80", final: "80" };
  assert.throws(told("The appraisal is $500 on both. The courier fee of $80 is new.", [appraisal, courier]), /"Courier fee"/);
  assert.throws(told("The appraisal is $500 on both. They also charge a courier fee of $80. Never saw it before.", [appraisal, courier]), /"Courier fee"/);
  assert.doesNotThrow(told("The appraisal is $500 on both. The courier fee of $80 is new.", [appraisal, { ...courier, estimate: "0" }]));
  const flood = { name: "Flood certification", kind: "no_shop", estimate: "25", final: "25" };
  const loan = { name: "Loan origination fee", kind: "lender", estimate: "900", final: "900" };
  assert.throws(told("The origination fee is $900 on both forms and the flood certification for $25 is new.", [loan, flood]), /"Flood certification"/);
  assert.throws(told("Flood certification $25 is new and the origination fee is $900 on both forms.", [loan, flood]), /"Flood certification"/);
  assert.throws(told("The flood certification, $25, wasn't on my Loan Estimate.", [loan, flood]), /"Flood certification"/);
  delete globalThis.document;
  assert.doesNotThrow(() => notSameAsNew({ lines: [condo] }));
});

test("a fixed rate turned adjustable is a changed loan product, which starts a new wait by itself", () => {
  for (const [said, product] of [
    ["My closing is in 4 days and my lender just changed the loan from fixed to adjustable. Can we still close?", true],
    ["They switched us from a 30-year fixed to a 5/1 ARM. Does closing have to wait?", true],
    ["The corrected form shows an adjustable rate turned into a fixed rate. Will it delay closing?", true],
    ["The new form added a balloon payment. Do we have to wait to close?", true],
    ["I have a fixed rate. We need to sign papers at the bank. Can we close Friday?", false],
    ["They changed the loan from conventional to FHA. Can we still close?", false],
    ["My rate is fixed and closing moved to Friday.", false],
  ]) {
    stubMessages([said]);
    for (const changed of ["unknown", "other", "apr", undefined]) {
      assert.equal(asVisitorSaid({ changed }).changed === "product", product, `${said} / ${changed}`);
    }
    if (product) assert.throws(() => explainRule({ topic: "interest_rate" }), /changed product/, said);
    else assert.doesNotThrow(() => explainRule({ topic: "interest_rate" }), said);
  }
});

test("a lender credit or refund the visitor already got is refused when the call leaves it out", () => {
  const bare = { lines: [{ name: "Underwriting", kind: "lender", estimate: "900", final: "1200" }] };
  const credit = (text, args = bare) => {
    stubMessages([text]);
    assert.throws(() => askForCredit(args), /lender gave a credit of \$300.*lender_credit_final 300/, text);
  };
  const refund = (text, args = bare) => {
    stubMessages([text]);
    assert.throws(() => askForCredit(args), /lender gave a refund of \$300.*already_refunded 300/, text);
  };
  const passes = (text, args = bare) => {
    stubMessages([text]);
    askForCredit(args);
  };
  for (const text of [
    "My lender gave me a $300 credit on the closing disclosure for the increase. Underwriting went from $900 to $1,200. Do they still owe me?",
    "My lender gave me a $300 credit. Underwriting went from $900 to $1,200.",
    "There is a $300 lender credit. Underwriting went from $900 to $1,200.",
    "They credited me $300. Underwriting went from $900 to $1,200.",
    "A credit of $300 from the lender. Underwriting went from $900 to $1,200.",
    "$300 lender credit on the closing disclosure. Underwriting went from $900 to $1,200.",
    "Underwriting went from $900 to $1,200, and my lender gave me a $300 credit.",
  ]) credit(text);
  stubMessages(["My lender gave me a $300 credit on the closing disclosure for the increase. Underwriting went from $900 to $1,200. Do they still owe me?"]);
  assert.throws(() => askForCredit(bare), (error) => error.message
    === "Nothing was checked: the visitor says the lender gave a credit of $300, and the call leaves it out. Call the tool again at once with lender_credit_final 300 and cure_in_credit 300.");
  for (const text of [
    "My lender gave me a $300 credit for the overcharge. Underwriting went from $900 to $1,200.",
    "There is a $300 lender credit for going over the limit. Underwriting went from $900 to $1,200.",
    "They credited me $300 to fix it. Underwriting went from $900 to $1,200.",
  ]) {
    stubMessages([text]);
    assert.throws(() => askForCredit(bare), /lender_credit_final 300 and cure_in_credit 300/, text);
  }
  stubMessages(["My lender gave me a $300 credit. Underwriting went from $900 to $1,200."]);
  assert.throws(() => askForCredit(bare), (error) => error.message
    === "Nothing was checked: the visitor says the lender gave a credit of $300, and the call leaves it out. Call the tool again at once with lender_credit_final 300.");
  askForCredit({ ...bare, lender_credit_final: "300" });
  stubMessages(["Underwriting went from $900 to $1,200. My lender gave me a $300 credit on the closing disclosure to fix it."]);
  assert.throws(() => askForCredit({ ...bare, lender_credit_final: "300" }), /same figures and cure_in_credit 300/);
  askForCredit({ ...bare, lender_credit_final: "300", cure_in_credit: "300" });
  askForCredit({ ...bare, lender_credit_final: "800" });
  assert.throws(() => askForCredit({ ...bare, lender_credit_estimate: "300", lender_credit_final: "300", cure_in_credit: "300" }), /lender_credit_estimate 0 and lender_credit_final 300 and cure_in_credit 300/);
  askForCredit({ ...bare, lender_credit_estimate: "0", lender_credit_final: "300", cure_in_credit: "300" });
  stubMessages(["My lender gave me a $300 credit on both forms. Underwriting went from $900 to $1,200."]);
  askForCredit({ ...bare, lender_credit_estimate: "300", lender_credit_final: "300" });
  askForCredit({ ...bare, cure_in_credit: "300" });
  askForCredit({ ...bare, lender_credit_estimate: "300", lender_credit_final: "0" });
  askForCredit({ ...bare, lender_credit_final: "0" });
  stubMessages(["My lender gave me a $300 credit. Underwriting went from $900 to $1,200."]);
  askForCredit({ ...bare, lender_credit_final: "$300.00" });
  for (const text of [
    "The lender already refunded $300. Underwriting went from $900 to $1,200.",
    "They refunded me $300. Underwriting went from $900 to $1,200.",
    "I got $300 back from the lender. Underwriting went from $900 to $1,200.",
    "They paid me back $300. Underwriting went from $900 to $1,200.",
  ]) refund(text);
  stubMessages(["The lender already refunded $300. Underwriting went from $900 to $1,200."]);
  assert.throws(() => askForCredit(bare), (error) => error.message
    === "Nothing was checked: the visitor says the lender gave a refund of $300, and the call leaves it out. Call the tool again at once with already_refunded 300.");
  askForCredit({ ...bare, already_refunded: "300" });
  for (const text of [
    "My credit report fee went from $30 to $50.",
    "My credit score dropped. Underwriting went from $900 to $1,200.",
    "I paid with a credit card. Underwriting went from $900 to $1,200.",
    "The seller gave me a $300 credit. Underwriting went from $900 to $1,200.",
    "I have a $300 tax credit. Underwriting went from $900 to $1,200.",
    "My lender gave me a $0 credit. Underwriting went from $900 to $1,200.",
    "My lender promised me a $300 credit. Underwriting went from $900 to $1,200.",
    "They offered a $300 lender credit. Underwriting went from $900 to $1,200.",
    "The lender will give me a $300 credit. Underwriting went from $900 to $1,200.",
    "The $300 lender credit was removed. Underwriting went from $900 to $1,200.",
    "The $300 lender credit is gone. Underwriting went from $900 to $1,200.",
    "The $300 lender credit is missing. Underwriting went from $900 to $1,200.",
    "Can I get a $300 refund? Underwriting went from $900 to $1,200.",
    "Should they refund me $300? Underwriting went from $900 to $1,200.",
    "How do I get $300 back? Underwriting went from $900 to $1,200.",
    "They never refunded me $300. Underwriting went from $900 to $1,200.",
    "My lender gave me a $300 credit on the Loan Estimate. Underwriting went from $900 to $1,200.",
    "The $300 lender credit dropped to nothing. Underwriting went from $900 to $1,200.",
    "My lender gave me a $300 credit, now it is $100.",
    "They credited my $2,000 earnest money deposit on the Closing Disclosure.",
    "They credited $2,000 earnest money on the Closing Disclosure.",
    "My Loan Estimate had a $1,200 lender credit, and my Closing Disclosure leaves it off.",
    "My lender gave me a $1,000 credit, but it dropped from $1,000 to $200.",
    "My lender never credited me $500.",
    "My lender gave me a $500 credit at first. They removed it before closing.",
    "My lender said they already refunded $400, but the money never showed up.",
    "The lender refunded me $300. Then they took it back.",
    "Underwriting went from $900 to $1,200.",
  ]) passes(text);
  stubMessages(["My lender gave me a $1,200 credit. Underwriting went from $900 to $1,500."]);
  assert.throws(() => askForCredit(bare), /credit of \$1,200.*lender_credit_final 1200/);
  const previous = globalThis.document;
  delete globalThis.document;
  try {
    askForCredit(bare);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("the bill check refuses a call that leaves out a credit the lender already gave", async () => {
  const previousFetch = globalThis.fetch;
  const posted = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    posted.push(JSON.parse(init.body));
    return Response.json({ owed_minor: 0, reasons: ["Checked."] });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const lines = [{ name: "Underwriting", kind: "lender", estimate: "900", final: "1200" }];
    stubMessages(["My lender gave me a $300 credit on the closing disclosure for the increase. Underwriting went from $900 to $1,200. Do they still owe me?"]);
    await assert.rejects(() => registered[0].execute({ lines }), /lender_credit_final 300 and cure_in_credit 300/);
    assert.deepEqual(posted, []);
    const kept = await registered[0].execute({ lines, lender_credit_final: "300", cure_in_credit: "300" });
    assert.deepEqual(posted, [{ lines, lender_credit_final: "300", cure_in_credit: "300" }]);
    assert.equal(kept.reasons[0], "Checked.");
    posted.length = 0;
    stubMessages(["The lender paid $300 of my appraisal. It was $500 and is now $800. My recording fee went from $100 to $180. There is a $300 lender credit."]);
    const aside = await registered[0].execute({
      lines: [
        { name: "Appraisal", kind: "no_shop", estimate: "500", final: "800" },
        { name: "Recording fee", kind: "recording", estimate: "100", final: "180" },
      ],
    });
    assert.deepEqual(posted, [{ lines: [{ name: "Recording fee", kind: "recording", estimate: "100", final: "180" }] }]);
    assert.match(aside.reasons.join(" "), /lender paid part of the appraisal/);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("a visitor's own closing is not read from a sample case, even with no amount", () => {
  const own = (said) => {
    stubMessages([].concat(said));
    assert.throws(() => notSampleCase(), /made up/, String(said));
  };
  const sample = (said) => {
    stubMessages([].concat(said));
    notSampleCase();
  };
  stubMessages(["What does Section J mean and where do I see what the lender owes me?"]);
  assert.throws(() => notSampleCase(), (error) => error.message
    === "Nothing was read: the visitor asked about their own closing, and the sample cases are made up. If they ask about a rule or a form, call website_explain_closing_rule. Else ask which fees rose, with the estimated and final amount of each.");
  assert.doesNotMatch((() => { try { notSampleCase(); } catch (error) { return error.message; } })(), /amounts they already gave/);
  for (const said of [
    "What does the lender owe me?",
    "Where do I see what they owe us?",
    "Is this my closing disclosure?",
    "These are our fees.",
    "The bill is mine.",
    "What do they owe me on my loan?",
  ]) own(said);
  own("My lender raised my appraisal fee from $500 to $900. If that's the case, am I owed a refund?");
  stubMessages(["My origination fee went from $1,500 to $2,100."]);
  assert.throws(() => notSampleCase(), /website_check_closing_bill with the amounts they already gave/);
  for (const said of [
    "Why is SYN-DEMO-0001 on hold, and what does the lender owe the buyer?",
    "show me a sample case",
    "Can you show me why it is on hold?",
    ["Why is SYN-DEMO-0001 on hold?", "What does the lender owe the buyer?"],
    ["Show me a sample case.", "Can you show me why it is on hold?"],
    "What is on hold?",
    "Which cases are held?",
  ]) sample(said);
});

test("taxes, dues, premiums, reserves and accounts are not asked who chose the company", () => {
  const line = (name, kind = "prepaid") => ({ lines: [{ name, kind, estimate: "300", final: "600" }] });
  stubMessages(["HOA dues went from $300 to $600, and property taxes escrow from $1,000 to $2,400."]);
  for (const name of ["Property taxes escrow", "property taxes escrow", "Homeowners insurance escrow", "tax escrow",
    "Tax escrow", "Initial escrow payment", "HOA dues", "Property tax", "Homeowner's insurance premium",
    "Insurance premium", "Escrow reserve", "Escrow account", "County taxes"]) {
    askWhoChose(line(name));
    askWhoChose(line(name, "listed"));
    askWhoChose(line(name, "own_choice"));
  }
  askWhoChose({ lines: [{ kind: "prepaid", estimate: "1000", final: "2400" }] });
  stubMessages(["My escrow fee went from $2,000 to $3,600."]);
  for (const name of ["Escrow fee", "escrow company fee", "Title insurance", "title and escrow", "Settlement fee", "Title fee"]) {
    assert.throws(() => askWhoChose(line(name, "no_shop")), /who chose the company/, name);
  }
  stubMessages(["My title insurance went from $900 to $1,300."]);
  assert.throws(() => askWhoChose(line("Title insurance", "listed")), /who chose the company/);
  stubMessages(["My settlement fee went from $500 to $900."]);
  assert.throws(() => askWhoChose(line("Settlement fee", "own_choice")), /who chose the company/);
});

const RENAMED_WHY = (extra, before = "$600.00") => `If it is the same service under a new name, ${extra === "$0.00" ? `nothing is owed for it, because it is not above the old estimate of ${before}` : `only ${extra} is owed for it, the part above the old estimate of ${before}`}. If it is a different service, the new fee counts in full. Ask the lender whether it replaced the old one.`;
const LATE_NOTE = "The 60 days in which a lender can put an overcharge right by itself have passed. You can still ask for the money in writing and complain to the Consumer Financial Protection Bureau at consumerfinance.gov/complaint. Time limits for a legal claim can be as short as one year from closing, so ask a lawyer soon if the amount matters to you.";
const NO_LETTER = "There is no letter to send, because these figures show nothing still owed.";
const SIGNING_NOTE = "Signing first does not stop a refund. The lender can still put an overcharge right within 60 days after closing, and after that you can still ask in writing. It is simplest to ask before closing.";

test("a dropped fee and a new fee of about the same amount may be the same service renamed", () => {
  const refund = {
    answer: "Possible refund of $600.00.",
    owed: "$600.00",
    owed_minor: 60000,
    reasons: ["Valuation fee was $0.00 and is now $600.00."],
  };
  const appraisal = { name: "Appraisal fee", kind: "lender", estimate: "600", final: "0" };
  const valuation = { name: "Valuation fee", kind: "no_shop", estimate: "0", final: "600" };
  const told = withRenamedReason(refund, { lines: [appraisal, valuation] });
  assert.equal(told.answer, "Possible refund of $600.00, unless the valuation fee is the appraisal fee under a new name.");
  assert.equal(told.reasons.at(-1), RENAMED_WHY("$0.00"));
  assert.equal(withRenamedReason(refund, { lines: [{ ...appraisal, name: "Appraisal" }, { ...valuation, name: "Valuation", estimate: "" }] }).answer,
    "Possible refund of $600.00, unless the valuation fee is the appraisal fee under a new name.");
  assert.equal(withRenamedReason(refund, { lines: [appraisal, { ...valuation, final: "750" }] }).reasons.at(-1), RENAMED_WHY("$150.00"));
  const several = withRenamedReason(refund, { lines: [
    appraisal,
    { name: "Survey", kind: "listed", estimate: "200", final: "0" },
    { name: "Valuation fee", kind: "affiliate", estimate: "", final: "610" },
    { name: "Courier fee", kind: "lender", estimate: "0", final: "80" },
  ] });
  assert.match(several.answer, /unless the valuation fee is the appraisal fee under a new name/);
  assert.equal(several.reasons.at(-1), RENAMED_WHY("$10.00"));
  for (const lines of [
    [appraisal, { ...valuation, kind: "own_choice" }],
    [{ ...appraisal, kind: "optional" }, valuation],
    [{ ...appraisal, final: "" }, valuation],
    [{ ...appraisal, estimate: "0" }, valuation],
    [appraisal, { ...valuation, estimate: "50" }],
    [appraisal, { ...valuation, final: "0" }],
    [appraisal],
  ]) {
    assert.equal(withRenamedReason(refund, { lines }), refund, JSON.stringify(lines));
  }
  const none = { answer: "No fee limit is exceeded by the figures entered.", owed_minor: 0, reasons: [] };
  assert.equal(withRenamedReason(none, { lines: [appraisal, valuation] }), none);
  const changed = { ...refund, answer: "Possible refund of $600.00 if the lender's change was not allowed or not sent on time." };
  assert.deepEqual(withRenamedReason(changed, { lines: [appraisal, valuation] }), {
    ...changed, reasons: [...changed.reasons, RENAMED_WHY("$0.00")],
  });
});

test("closing more than 60 days ago adds the late-repair reason and not the signing note", () => {
  const refund = { owed_minor: 40000, answer: "Possible refund of $400.00.", reasons: ["Over the limit."] };
  const late = (said) => {
    stubMessages([].concat(said));
    const signed = withSigningReason(refund);
    const told = withLateReason(signed);
    assert.equal(told.reasons.at(-1), LATE_NOTE, String(said));
    assert.equal(told.reasons.includes(SIGNING_NOTE), false, String(said));
  };
  const soon = (said) => {
    stubMessages([].concat(said));
    assert.equal(withLateReason(refund), refund, String(said));
  };
  for (const said of [
    "We closed 8 months ago. The appraisal went from $500 to $900.",
    "It has been 3 months since closing. Origination went from $1,000 to $1,400.",
    "We closed 90 days ago. The appraisal went from $500 to $900.",
    "We closed a year ago. The credit report fee went from $30 to $80.",
    "Closing was 8 months ago and the appraisal is now $900, was $500.",
  ]) late(said);
  late("We closed in March 2024. The appraisal went from $500 to $900.");
  for (const said of [
    "We closed 3 weeks ago. The appraisal went from $500 to $900.",
    "We closed last month. The appraisal went from $500 to $900.",
    "We are closing in 2 months. The appraisal went from $500 to $900.",
    "The lender closed my case 3 months ago. The appraisal went from $500 to $900.",
    "I applied 8 months ago. The appraisal went from $500 to $900.",
    "We closed 60 days ago. The appraisal went from $500 to $900.",
    "My appraisal went from $500 to $900.",
  ]) soon(said);
  stubMessages(["We closed 8 months ago and I already signed. The appraisal went from $500 to $900."]);
  assert.equal(withSigningReason(refund), refund);
  assert.equal(withLateReason(withSigningReason(refund)).reasons.at(-1), LATE_NOTE);
  stubMessages(["I close tomorrow and my underwriting fee jumped from $700 to $1,100. Should I sign?"]);
  assert.equal(withSigningReason(refund).reasons.at(-1), SIGNING_NOTE);
  assert.equal(withLateReason(refund), refund);
  const none = { ...refund, owed_minor: 0 };
  assert.equal(withLateReason(none), none);
  const previous = globalThis.document;
  delete globalThis.document;
  try {
    assert.equal(withLateReason(refund), refund);
  } finally {
    if (previous === undefined) delete globalThis.document;
    else globalThis.document = previous;
  }
});

test("who chose the company includes a lender pick, no choice, and no shop, but not a question or a need to pay", () => {
  const args = { lines: [{ name: "Title search", kind: "no_shop", estimate: "400", final: "600" }] };
  for (const said of [
    "Title search was lender's pick, no choice. It went from $400 to $600.",
    "Title search was the lender's choice. It went from $400 to $600.",
    "We had no choice on the title search. It went from $400 to $600.",
    "I couldn't shop for the title search. It went from $400 to $600.",
    "We were not allowed to shop for title search. It went from $400 to $600.",
    "The title search was assigned by the lender. It went from $400 to $600.",
    "Title search, $400 now $600, lender's pick.",
  ]) {
    stubMessages([said]);
    askWhoChose(args);
  }
  for (const said of [
    "Title search went from $400 to $600. I had no choice but to pay.",
    "Title search went from $400 to $600. Is that my lender's choice?",
    "Title search went from $400 to $600.",
    "Is the title search the lender's pick? It went from $400 to $600.",
  ]) {
    stubMessages([said]);
    assert.throws(() => askWhoChose(args), /who chose the company/, said);
  }
});

test("nothing owed and no letter says there is no letter to send", () => {
  const none = { owed_minor: 0, answer: "No fee limit is exceeded by the figures entered.", reasons: ["Checked."], letter: null };
  assert.deepEqual(withNoLetterReason(none).reasons, ["Checked.", NO_LETTER]);
  assert.deepEqual(withNoLetterReason({ ...none, letter: undefined }).reasons, ["Checked.", NO_LETTER]);
  const missing = { owed_minor: 0, reasons: [] };
  assert.deepEqual(withNoLetterReason(missing).reasons, [NO_LETTER]);
  const withLetter = { ...none, letter: "Please refund $0.00." };
  assert.equal(withNoLetterReason(withLetter), withLetter);
  const owed = { owed_minor: 60000, reasons: ["Over."], letter: null };
  assert.equal(withNoLetterReason(owed), owed);
  const bare = { owed_minor: 0 };
  assert.equal(withNoLetterReason(bare), bare);
});

test("an own-choice rise above 10% of the estimate names the what-if amounts for the first such line", () => {
  const title = { name: "Title fee", kind: "own_choice", estimate: "1200", final: "1600" };
  const what = "Only if they ask what if: had the title fee gone to an independent company from the lender's list, it would be in the 10% group; by itself it could rise $120.00, so $280.00 of the $400.00 rise would be over that limit. Had the lender required the company, or had it been the lender's affiliate, the whole rise of $400.00 would be over the limit.";
  assert.equal(withWhatIf({ reasons: [] }, { lines: [title] }).what_if, what);
  const second = { name: "Survey", kind: "own_choice", estimate: "400", final: "500" };
  assert.equal(withWhatIf({ reasons: [] }, { lines: [title, second] }).what_if, what);
  assert.match(withWhatIf({ reasons: [] }, { lines: [second] }).what_if, /had the survey gone to an independent company.*\$60\.00 of the \$100\.00 rise.*\$100\.00/);
  for (const line of [
    { ...title, final: "1320" },
    { ...title, final: "1200" },
    { ...title, kind: "listed" },
    { ...title, kind: "no_shop" },
    { name: "Appraisal", kind: "no_shop", estimate: "500", final: "900" },
  ]) {
    const same = { reasons: [] };
    assert.equal(withWhatIf(same, { lines: [line] }), same, JSON.stringify(line));
  }
});

test("the bill check treats a renamed fee as conditional and names the own-choice what-if", async () => {
  const previousFetch = globalThis.fetch;
  stubMessages(["My lender dropped the appraisal fee from $600 to $0 but added a $600 valuation fee. I found the title company myself; the title fee went from $1,200 to $1,600."]);
  const lines = [
    { name: "Appraisal fee", kind: "lender", estimate: "600", final: "0" },
    { name: "Valuation fee", kind: "lender", estimate: "0", final: "600" },
    { name: "Title fee", kind: "own_choice", estimate: "1200", final: "1600" },
  ];
  const body = {
    answer: "Possible refund of $600.00.",
    owed: "$600.00",
    owed_minor: 60000,
    reasons: ["Valuation fee was $0.00 and is now $600.00."],
    letter: "Please refund $600.00.",
  };
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    return Response.json(body);
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const result = await registered[0].execute({ lines });
    assert.equal(result.answer, "Possible refund of $600.00, unless the valuation fee is the appraisal fee under a new name.");
    assert.equal(result.reasons.includes(RENAMED_WHY("$0.00")), true);
    assert.match(result.reasons.join(" "), /Title fee rose \$400\.00\. It has no limit/);
    assert.equal(result.what_if, "Only if they ask what if: had the title fee gone to an independent company from the lender's list, it would be in the 10% group; by itself it could rise $120.00, so $280.00 of the $400.00 rise would be over that limit. Had the lender required the company, or had it been the lender's affiliate, the whole rise of $400.00 would be over the limit.");
    stubMessages(["My lender sent a revised Loan Estimate. The appraisal fee dropped from $600 to $0 and a $600 valuation fee was added."]);
    const cited = await registered[0].execute({ lines: lines.slice(0, 2) });
    assert.equal(cited.answer, "Possible refund of $600.00 if the lender's change was not allowed or not sent on time.");
    assert.equal(cited.reasons.includes(RENAMED_WHY("$0.00")), true);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("closed long ago is judged against the calendar, and only for the visitor's own closing", () => {
  const winter = new Date(2027, 0, 2);
  const summer = new Date(2027, 6, 1);
  for (const [said, now, late] of [
    ["We closed last year.", winter, false], // it may have been two weeks ago
    ["We closed last year.", summer, true],
    ["We closed in November.", winter, false],
    ["We closed in October.", winter, true],
    ["I closed on March 3, 2026.", winter, true],
    ["We closed in May.", summer, false],
    ["I closed eight months ago.", winter, true],
    ["We closed a year and a half ago.", winter, true],
    ["It has been 3 months since closing.", winter, true],
    ["We closed two months ago.", winter, false],
    ["I closed 3 weeks ago on a 30 year loan.", winter, false],
    ["We closed on a 30 year loan 2 weeks ago.", winter, false],
    ["The lender closed my case 3 months ago.", winter, false],
    ["I applied 8 months ago and closed last week.", winter, false],
    ["We are closing in 3 months.", winter, false],
    ["Closing is in March.", winter, false],
    ["We haven't closed yet, we got pre-approved 4 months ago.", winter, false],
    ["I closed on my last house 3 years ago, and we're closing tomorrow.", winter, false],
    ["We closed on January 1.", new Date(2027, 2, 15), true],
    ["We closed on January 20.", new Date(2027, 2, 15), false],
  ]) {
    stubMessages([said]);
    assert.equal(closedLongAgo(now), late, `${said} ${now.toDateString()}`);
  }
});

test("a visitor who asks about a company they named is not asked who chose it", () => {
  for (const said of [
    "Title went from $1,200 to $1,600 and I picked them myself, is that allowed?",
    "Title went from $1,200 to $1,600, they were on the lender's list, is that ok?",
  ]) {
    stubMessages([said]);
    assert.doesNotThrow(() => askWhoChose({ lines: [{ name: "Title", kind: "listed", estimate: "1200", final: "1600" }] }), said);
  }
});

test("one question about waiving does not answer the next, and waiving a fee is not waiving the wait", async () => {
  const registered = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ items: [] });
  try {
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
  } finally {
    globalThis.fetch = previousFetch;
  }
  const check = registered.find((item) => item.name === "check_closing_date");
  const ask = async (said, args) => { stubMessages([].concat(said)); return (await check.execute(args)).answer; };
  assert.match(await ask("My lender wants me to waive the three day wait so we can close tomorrow. Can I?", {}), /real personal financial emergency/);
  const arrived = { arrived: "January 8", closing: "January 12" };
  assert.match(await ask(["Can I waive the wait?", "I got the disclosure January 8. Closing is January 12."], arrived), /allowed|too soon/);
  assert.match(await ask("I signed an escrow waiver. I got the disclosure January 8. Is January 12 fine for closing?", arrived), /allowed|too soon/);
  assert.match(await ask("When can I close my cash-out refinance and get the money? I got the disclosure January 8.", { arrived: "January 8" }), /January 1[1-3]/);
  assert.match(await ask("They will waive the appraisal fee. I got the disclosure January 8. Is January 12 fine for closing?", arrived), /allowed|too soon/);
  stubMessages(["They emailed the closing disclosure on Wednesday January 6. I have not opened it. Closing is Monday January 11. Is that ok?"]);
  for (const args of [{ arrived: "January 6" }, { sent: "January 6" }, { arrived: "January 6", sent: "January 6" }]) {
    assert.deepEqual(asVisitorSaid({ ...args, closing: "January 11" }), { arrived: undefined, sent: "January 6", closing: "January 11", changed: undefined });
  }
});

test("a form that has not arrived or been opened is counted from the day it was sent", () => {
  for (const not of ["It hasn't arrived.", "I havent opened it.", "It never came.", "I did not get it yet."]) {
    stubMessages([`They emailed the closing disclosure on January 6. ${not} Closing is January 11.`]);
    assert.equal(asVisitorSaid({ arrived: "January 6", closing: "January 11" }).sent, "January 6", not);
  }
  stubMessages(["They emailed the closing disclosure and I got it January 6. Closing is January 11."]);
  assert.equal(asVisitorSaid({ arrived: "January 6", closing: "January 11" }).arrived, "January 6");
});

test("Antigravity's round 55 sentences: other waivers, cash to close, corrected forms and the cancel deadline", async () => {
  const registered = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ items: [] });
  try {
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
  } finally {
    globalThis.fetch = previousFetch;
  }
  const tool = (name) => registered.find((item) => item.name === name);
  const date = async (said, args) => { stubMessages([said]); return (await tool("check_closing_date").execute(args)).answer; };
  const jan4 = { arrived: "January 4, 2027" };
  assert.match(await date("We got an escrow waiver, our CD came Jan 4, can we close Jan 6?", { ...jan4, closing: "January 6, 2027" }), /^No, .*January 7/);
  assert.match(await date("We signed a waiver of the fee before closing. The CD came Jan 4.", jan4), /January 7/);
  assert.match(await date("I'm doing a cash-out refinance and bringing cash to close. When is my earliest closing? Got the CD Jan 4.", jan4), /January 7/);
  assert.match(await date("When do we bring funds to close on our refinance? We got the CD Jan 4.", jan4), /January 7/);
  assert.match(await date("When can I get my cash out on my refinance?", {}), /only after that time has passed/);
  assert.match(await date("Can I waive the 3-day right to cancel after signing?", {}), /You can waive this right only/);
  for (const not of ["it hasn't been received yet", "it has not been delivered yet", "I haven't signed it yet"]) {
    assert.match(await date(`They emailed the CD on January 4, and ${not}. When can we close?`, jan4), /January 11/, not);
  }
  assert.match(await date("They emailed the CD on January 4, and I opened it the same day. When can we close?", jan4), /January 7/);
  assert.doesNotMatch(await date("I got the first CD Monday and my wife got the corrected CD Wednesday. When can we close?", jan4), /earlier day counts/);
  assert.doesNotMatch(await date("My wife and I got our CD Monday and we had our closing set for Friday.", jan4), /earlier day counts/);
  assert.match(await date("I got the Closing Disclosure on Jan 4 and my wife got the Closing Disclosure on Jan 6. When can we close?", jan4), /earlier day counts/);
  const paid = /^If you have not cancelled, the lender can pay you from Thursday, January 21, 2027, the day after your right to cancel ends\. Your last day to cancel is Wednesday, January 20, 2027, until midnight, if you sign a refinance of the home you live in on Friday, January 15, 2027 and have the notice and the loan disclosures by then\. Martin Luther King Jr\. Day does not count\. Saturdays count\./;
  const asked = "My refinance closes Friday January 15, 2027. When do I get the money?";
  const paidAnswer = await date(asked, { closing: "January 15" });
  assert.match(paidAnswer, paid);
  assert.doesNotMatch(paidAnswer, /The lender can pay the money to you after that/);
  const ruledPaid = (await tool("explain_closing_rule").execute({ topic: "cancel_after_signing" })).answer;
  assert.match(ruledPaid, paid);
  assert.doesNotMatch(ruledPaid, /The lender can pay the money to you after that/);
  stubMessages(["I never got a closing disclosure and closing is tomorrow morning."]);
  assert.equal(asVisitorSaid({}).closing, "tomorrow");
  assert.match((await tool("check_closing_date").execute({ closing: "tomorrow morning" })).answer, /^No, .* too soon if you do not have/);
});

test("a signed refinance names the last day from that signing, and a payout question starts with the money", async () => {
  const registered = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ items: [] });
  try {
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
  } finally {
    globalThis.fetch = previousFetch;
  }
  const tool = (name) => registered.find((item) => item.name === name);
  const signed = "Your last day to cancel is Wednesday, January 6, 2027, until midnight, because you signed on Saturday, January 2, 2027. That is for a refinance of the home you live in, if you had the notice and the loan disclosures by then.";
  for (const said of [
    "we signed our refinance today January 2, 2027",
    "I signed Friday January 1, 2027 for our refinance",
    "we closed yesterday January 1, 2027 on our refinance",
  ]) {
    stubMessages([said]);
    const answer = (await tool("explain_closing_rule").execute({ topic: "cancel_after_signing" })).answer;
    if (said.includes("January 2")) assert.match(answer, new RegExp(`^${signed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`), said);
    else assert.match(answer, /^Your last day to cancel is Tuesday, January 5, 2027, until midnight, because you signed on Friday, January 1, 2027\./, said);
  }
  stubMessages(["My refinance closes Friday January 15, 2027. When do I get the money?"]);
  const paid = (await tool("check_closing_date").execute({ closing: "January 15" })).answer;
  assert.match(paid, /^If you have not cancelled, the lender can pay you from Thursday, January 21, 2027, the day after your right to cancel ends\./);
  assert.match(paid, /Your last day to cancel is Wednesday, January 20, 2027/);
  assert.doesNotMatch(paid, /The lender can pay the money to you after that/);
  stubMessages(["When do I get my money after a refinance?"]);
  assert.equal((await tool("check_closing_date").execute({})).answer, explainClosingRule({ topic: "cancel_after_signing" }).answer);
});

test("a year the visitor never typed is dropped, and one they typed is kept", () => {
  stubMessages(["We close January 8. When is the latest day they can email the closing disclosure?"]);
  for (const [day, want] of [["January 8, 2026", "January 8"], ["January 8 2026", "January 8"], ["2026-01-08", "01/08"], ["1/8/2026", "1/8"], ["Friday", "Friday"]]) {
    assert.equal(asVisitorSaid({ closing: day }).closing, want);
  }
  stubMessages(["We closed January 8, 2026. I got the disclosure 1/5/26."]);
  assert.equal(asVisitorSaid({ closing: "January 8, 2026" }).closing, "January 8, 2026");
});

test("owner's title insurance is optional unless the lender requires it, so nobody is asked who chose it", () => {
  const args = (kind) => ({ lines: [{ name: "Owner's title insurance", kind, estimate: "900", final: "1150" }] });
  stubMessages(["Owner's title insurance went from $900 to $1,150. Is that allowed?"]);
  askWhoChose(args("optional"));
  assert.throws(() => askWhoChose(args("listed")), /again at once with kind optional/);
  stubMessages(["My lender requires owner's title insurance. It went from $900 to $1,150."]);
  askWhoChose(args("no_shop"));
  stubMessages(["Lender's title insurance went from $900 to $1,150."]);
  assert.throws(() => askWhoChose({ lines: [{ name: "Lender's title insurance", kind: "listed", estimate: "900", final: "1150" }] }), /who chose the company/);
});

test("money already wired starts with the bank, and a question beforehand does not", async () => {
  const registered = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ items: [] });
  try {
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
  } finally {
    globalThis.fetch = previousFetch;
  }
  const rule = registered.find((item) => item.name === "explain_closing_rule");
  const ask = async (said) => { stubMessages([said]); return (await rule.execute({ topic: "wire_instructions" })).answer; };
  for (const said of ["I just wired my down payment to a new routing number from an email. What now?", "We've already sent the money."]) assert.match(await ask(said), /^Call your bank now/, said);
  assert.match(await ask("They sent new wire instructions. Should I send it?"), /^Do not send the money on an email alone/);
});

test("an escrow deposit given after the estimate, or on a rental, is not the lone deposit", async () => {
  const previousFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: SCHEMA }] });
    }
    fetches += 1;
    return Response.json({ owed_minor: 0, reasons: [] });
  };
  const registered = [];
  try {
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const bill = registered.find((d) => d.name === "check_closing_bill");
    const args = { lines: [{ name: "Escrow deposit", kind: "prepaid", estimate: "2400", final: "3100" }] };
    stubMessages(["My first form showed $2,400 for the escrow deposit.", "Now the escrow deposit is $3,100. Is that allowed?"]);
    await bill.execute(args);
    assert.equal(fetches, 1);
    stubMessages(["Is a $3,200 escrow deposit on my rental property too high? I will only rent it out."]);
    await assert.rejects(() => bill.execute(args), (error) => /Nothing was checked/.test(error.message) && !/cushion/.test(error.message));
  } finally {
    globalThis.fetch = previousFetch;
  }
});
