// The public chat's guards around a typed bill check: a guessed closing date is dropped,
// and the page says how each fee was sorted.
// Run: node --test tests/js/bill_chat.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { askWhoChose, asVisitorSaid, namesDate, SiteActions, withNoLimitReason, withoutGuessedDate } from "../../frontend/agent/site-actions.js";
import { sortNote, watchFigures } from "../../frontend/agent/figures.js";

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
