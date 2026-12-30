// The title company's "Check it with Verdict" step: what it sends, and what it makes of the reply.
// Run: node --test tests/js/check_fees.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

import { FEES, billArguments, initCheckFees, readReply } from "../../peers/title_escrow/js/check-fees.js";

const finals = () => FEES.map((f) => f.final);

/** Just enough of a page for the step: elements that keep their children and listeners. */
function page() {
  class Node {
    constructor(tag) { Object.assign(this, { tag, children: [], listeners: {}, attributes: {}, textContent: "", value: "" }); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(type, listener) { this.listeners[type] = listener; }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; }
    focus() { page.focused = this; }
    get text() { return this.textContent + this.children.map((c) => (typeof c === "string" ? c : c.text)).join(" "); }
    all(tag) { return this.children.filter((c) => typeof c !== "string").flatMap((c) => [...(c.tag === tag ? [c] : []), ...c.all(tag)]); }
  }
  const ids = Object.fromEntries(["#fees-rows", "#fees-check-button", "#fees-status", "#fees-result"].map((id) => [id, new Node("div")]));
  globalThis.document = { createElement: (tag) => new Node(tag), querySelector: (id) => ids[id] };
  const [rows, check, status, result] = Object.values(ids);
  const press = (label) => result.all("button").find((b) => b.text.trim() === label).listeners.click();
  const type = (i, value) => { const input = rows.all("input")[i]; input.value = value; input.listeners.input(); };
  return { rows, check, status, result, press, type, ask: () => check.listeners.click() };
}

test("only dollar amounts are sent, with exactly these arguments", () => {
  assert.deepEqual(billArguments(["$1,450.50", " 1050 ", "750", "275", "0"]).args, { lines: [
    { name: "Loan origination fee", kind: "lender", estimate: "1,200", final: "$1,450.50" },
    { name: "Lender's title insurance", kind: "listed", estimate: "900", final: "1050" },
    { name: "Settlement fee", kind: "listed", estimate: "600", final: "750" },
    { name: "Title search", kind: "listed", estimate: "250", final: "275" },
    { name: "Recording fee", kind: "recording", estimate: "150", final: "0" },
  ] });
  assert.deepEqual(billArguments(["", "12,50", "-5", "abc", "1.234"]), { bad: [0, 1, 2, 3, 4] });
});

test("a reply of the wrong shape is refused, and long text is cut", () => {
  for (const odd of [null, "text", {}, { answer: "", reasons: [] }, { answer: 5, reasons: [] },
    { answer: "a" }, { answer: "a", reasons: "x" }, { answer: "a", reasons: [{}] }]) {
    assert.throws(() => readReply(odd), JSON.stringify(odd));
  }
  const long = readReply({ answer: "a".repeat(900), reasons: Array(40).fill("r".repeat(900)) });
  assert.equal(long.answer.length, 501);
  assert.equal(long.reasons.length, 10);
  assert.equal(long.reasons[0].length, 501);
});

test("declining contacts nobody; allowing sends what the card showed, once", async () => {
  const p = page();
  const calls = [];
  initCheckFees({ read: async (...call) => { calls.push(call); return { answer: "From Verdict.", reasons: ["One reason."] }; } });
  p.ask();
  assert.equal(calls.length, 0);
  p.press("Decline");
  assert.equal(calls.length, 0);
  assert.equal(p.status.textContent, "Verdict was not contacted.");
  p.ask();
  const card = p.result.text;
  await p.press("Allow once");
  assert.deepEqual(calls, [["check_closing_bill", billArguments(finals()).args]]);
  for (const line of calls[0][1].lines) assert.ok(card.includes(`estimate $${line.estimate}, final $${line.final}`), line.name);
  assert.match(p.result.text, /From Verdict\..*One reason\..*only sent the fees/);
});

test("a bad amount shows no consent card", () => {
  const p = page();
  initCheckFees({ read: () => assert.fail("contacted") });
  p.type(2, "lots");
  p.ask();
  assert.equal(p.result.children.length, 0);
  assert.match(p.status.textContent, /dollar amount.*Settlement fee/);
  assert.equal(p.rows.all("input")[2].attributes["aria-invalid"], "true");
});

test("changing a figure removes the card, the result and any late reply", async () => {
  const p = page();
  let answer;
  initCheckFees({ read: () => new Promise((resolve) => { answer = resolve; }) });
  p.ask();
  p.type(0, "1,300");
  assert.equal(p.result.children.length, 0);
  p.ask();
  const sent = p.press("Allow once");
  p.type(0, "1,200");
  answer({ answer: "Old figures.", reasons: [] });
  await sent;
  assert.equal(p.result.children.length, 0);
  assert.equal(p.status.textContent, "");
  assert.equal(p.check.disabled, false);
});

test("a failure gives a plain message and the button works again", async () => {
  const p = page();
  initCheckFees({ read: async () => ({ unexpected: true }) });
  p.ask();
  await p.press("Allow once");
  assert.match(p.status.textContent, /could not check/);
  assert.equal(p.result.children.length, 0);
  assert.equal(p.check.disabled, false);
});
