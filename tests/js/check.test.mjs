import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const node = (tag) => ({
  tag, children: [], dataset: {}, value: "", files: [], isConnected: true,
  append(...nodes) {
    if (nodes.length && nodes.every((n) => typeof n === "string")) this.textContent = nodes.join("");
    this.adopt(nodes.filter((n) => typeof n !== "string"));
  },
  replaceChildren(...nodes) { this.children = []; this.adopt(nodes); },
  adopt(nodes) { for (const n of nodes) { n.detach(); n.parent = this; this.children.push(n); } },
  detach() { if (this.parent) this.parent.children = this.parent.children.filter((n) => n !== this); },
  insertBefore(n, next) { n.detach(); n.parent = this; this.children.splice(this.children.indexOf(next), 0, n); },
  scrollIntoView(options) { this.scrolled = true; this.scrollOptions = options; },
  remove() { this.detach(); this.isConnected = false; },
  closest(tag) { return this.tag === tag ? this : this.parent?.closest(tag) ?? null; },
  addEventListener(event, handler) { this[event] = handler; },
  dispatchEvent(event) { this[event?.type]?.(); },
  focus(options) { document.activeElement = this; this.focusOptions = options; },
  querySelectorAll(selector) {
    return this.children.flatMap((child) => {
      const hit = selector === child.tag || selector === `.${child.className}`
        || (selector === "[data-field]" && child.dataset.field)
        || (selector === "[data-review]" && "review" in child.dataset)
        || selector === `[data-field="${child.dataset.field}"]`;
      return [...(hit ? [child] : []), ...child.querySelectorAll(selector)];
    });
  },
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
});
const page = (html) => Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, node(id)]));

test("after a prefill, fees that need nothing are folded and every fee is still checked", async (t) => {
  const html = await readFile(new URL("../../frontend/check/index.html", import.meta.url), "utf8");
  const ui = page(html);
  ui.bill.append(node("[type=submit]"));
  ui.bill.requestSubmit = () => ui.bill.submit({ preventDefault() {} });
  ui["estimate-pdf"].files = [new Blob(["a"])];
  ui["final-pdf"].files = [new Blob(["b"])];
  globalThis.document = { getElementById: (id) => ui[id], createElement: node };
  globalThis.location = new URL("https://verdict.test/check/");
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.document; delete globalThis.location; delete globalThis.confirm; });

  const kinds = ["lender", "listed", "own_choice"];
  const properties = {
    transaction_type: { enum: ["closed_end"], "x-labels": ["Mortgage"] },
    lines: { items: { properties: { kind: { enum: kinds, "x-labels": kinds, "x-details": kinds } } } },
  };
  const lines = [
    { name: "Origination fee", kind: "lender", estimate: "100.00", final: "100.00" },
    { name: "Survey fee", kind: "", estimate: "", final: "90.00", ask_provider: true },
    { name: "Underwriting fee", kind: "lender", estimate: "50.00", final: "50.00" },
    { name: "Appraisal fee", kind: "lender", estimate: null, final: "600.00" },
    { name: "Title search", kind: "", estimate: "700.00", final: null, ask_provider: true },
  ];
  const sent = [];
  let reads = 0; // the first upload finds the reader busy
  t.mock.method(globalThis, "setTimeout", (done) => setImmediate(done));
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.pathname.endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", input_schema: { properties } }] });
    }
    if (url.pathname.endsWith("/bill-prefill")) {
      return reads++ ? Response.json({ lines, payers_known: true }) : Response.json({ code: "BUSY", message: "busy" }, { status: 429 });
    }
    sent.push(JSON.parse(init.body));
    return Response.json({ message: "Underwriting fee: estimate must be a dollar amount" }, { status: 422 });
  });
  await import("../../frontend/check/check.js?fold");
  await new Promise(setImmediate);
  await ui.prefill.click();
  assert.equal(reads, 2);

  const fold = () => ui.rows.querySelector(".folded");
  const names = (box) => box.querySelectorAll('[data-field="name"]').map((input) => input.value);
  const outside = () => names({ querySelectorAll: (q) => ui.rows.children.filter((c) => c.className === "fee-row")
    .flatMap((row) => row.querySelectorAll(q)) });
  assert.deepEqual(outside(), ["Appraisal fee", "Title search"], "an unread amount keeps a fee in view");
  assert.deepEqual(names(fold()), ["Survey fee", "Origination fee", "Underwriting fee"]);
  assert.ok(!fold().open);
  const summary = () => fold().querySelector("summary").textContent;
  assert.equal(summary(), "3 fees read from your forms. 1 of them waits for your answer above. "
    + "Open to compare them with your forms.");
  assert.equal(ui["need-count"].textContent,
    "Answer the question above, which covers 2 fees. Also, 2 fees need your answer on their rows.");
  const asked = () => ui["shop-list"].querySelectorAll("span").map((span) => span.textContent);
  assert.deepEqual(asked(), ["Survey fee · no estimate → $90.00", "Title search · $700.00 → not read"]);
  const survey = fold().querySelector(".fee-row");
  const retype = (key, value) => {
    survey.querySelector(`[data-field="${key}"]`).value = value;
    ui.bill.input({ target: survey.querySelector(`[data-field="${key}"]`) });
    return asked()[0];
  };
  assert.equal(retype("final", ""), "Survey fee · no estimate → nothing paid");
  assert.equal(retype("lender_paid", "90"), "Survey fee · no estimate → lender paid");
  retype("lender_paid", "");
  retype("final", "90.00");

  // The check goes to the question, not to a select in the closed fold, and sets nothing.
  await ui.bill.requestSubmit();
  assert.equal(sent.length, 0);
  assert.match(ui["shop-missing"].textContent, /Answer this first.*Set these kinds/);
  assert.equal(document.activeElement, ui["shop-list"].querySelector("input"));
  assert.equal(ui.shop.scrolled, true);
  assert.ok(!fold().open);
  assert.ok(ui.rows.querySelectorAll("select").slice(0, 2).some((s) => !s.value));

  ui["shop-set"].click();
  assert.equal(ui.shop.hidden, true);
  assert.equal(document.activeElement, ui.status);
  assert.equal(ui["need-count"].textContent, "2 fees need your answer on their rows.");
  assert.doesNotMatch(summary(), /answer/);
  for (const [input, value] of ui.rows.querySelectorAll("[data-review]").map((input, i) => [input, ["500", "800"][i]])) {
    input.value = value;
    ui.bill.input({ target: input });
  }
  assert.match(ui["need-count"].textContent, /Nothing is left to answer.*your forms/);
  assert.deepEqual(outside(), ["Appraisal fee", "Title search"], "nothing moves while it is typed in");

  // A problem inside the fold opens it before the focus goes there.
  const [, select] = fold().querySelectorAll("select");
  select.value = "";
  await ui.bill.requestSubmit();
  assert.equal(fold().open, true);
  assert.equal(document.activeElement, select);
  select.value = "lender";
  fold().open = false;

  await ui.bill.requestSubmit();
  assert.equal(fold().open, true, "a server error that names a folded fee can be found");
  assert.deepEqual(sent[0].lines.map((line) => [line.name, line.kind, line.estimate, line.final]), [
    ["Appraisal fee", "lender", "500", "600.00"], ["Title search", "listed", "700.00", "800"],
    ["Survey fee", "listed", "", "90.00"], ["Origination fee", "lender", "100.00", "100.00"], ["Underwriting fee", "lender", "50.00", "50.00"],
  ]);

  ui.paste.value = "Courier fee; 10; 20";
  ui["use-paste"].click();
  assert.equal(ui["need-count"].textContent, "1 fee needs your answer on its row.");
  assert.deepEqual(outside(), ["Appraisal fee", "Title search", "Courier fee"], "a pasted fee is not folded");

  const removeFolded = () => fold().querySelectorAll("button")[0].click();
  removeFolded();
  removeFolded();
  assert.match(fold().querySelector("summary").textContent, /^1 fee read from your forms\. Open to compare it /);
  removeFolded();
  assert.equal(fold(), null);

  ui.bill.requestSubmit = () => { ui.bill.pending = ui.bill.submit({ preventDefault() {} }); };
  ui.example.click();
  await ui.bill.pending;
  assert.equal(fold(), null, "the example is not folded");
  assert.equal(ui["need-count"].hidden, true);
});

test("the example waits for fee kinds, uses the bill form and protects edits", async (t) => {
  const html = await readFile(new URL("../../frontend/check/index.html", import.meta.url), "utf8");
  assert.match(html, /id="example"[^>]*class="primary"[^>]*disabled>Run example check/);
  const ui = page(html);
  const submit = node("[type=submit]");
  ui.bill.append(submit);
  ui.bill.requestSubmit = () => { ui.bill.pending = ui.bill.submit({ preventDefault() {} }); };
  globalThis.document = { getElementById: (id) => ui[id], createElement: node };
  globalThis.location = new URL("https://verdict.test/check/");
  globalThis.confirm = t.mock.fn(() => false);
  t.after(() => { delete globalThis.document; delete globalThis.location; delete globalThis.confirm; });

  const kinds = ["lender", "no_shop", "listed", "recording"];
  const properties = {
    transaction_type: { enum: ["closed_end"], "x-labels": ["Mortgage"] },
    lines: { items: { properties: { kind: { enum: kinds, "x-labels": kinds, "x-details": kinds } } } },
  };
  let load;
  const catalog = new Promise((resolve) => { load = resolve; });
  const out = { answer: "Possible refund of $545.00.", owed: "$545.00", owed_minor: 54500, reasons: ["Appraisal"],
    refund_deadline: "2027-02-16",
    letter: "To: [Lender]\nLoan number: [Loan number]\n[Property address]\nPlease refund $545.00.\n[Your name]", caveats: [], sources: [] };
  const fetch = t.mock.method(globalThis, "fetch", async (url) => url.pathname.endsWith("/capabilities") ? catalog : Response.json(out));
  const { EXAMPLE } = await import("../../frontend/check/check.js");
  assert.ok(Date.now() - Date.parse(EXAMPLE.closingDate) < 20 * 86_400_000, "its refund date is still ahead");
  assert.equal(ui.example.disabled, true);
  load(Response.json({ items: [{ name: "check_closing_bill", input_schema: { properties } }] }));
  await new Promise(setImmediate);
  assert.equal(ui.example.disabled, false);
  ui.transaction.value = "closed_end";
  ui.example.click();
  assert.equal(confirm.mock.callCount(), 0);
  assert.equal(ui.example.disabled, true);
  await ui.bill.pending;
  const [url, options] = fetch.mock.calls[1].arguments;
  assert.equal(url.href, "https://verdict.test/v1/public/bill-check");
  assert.equal(options.method, "POST");
  assert.equal(options.credentials, "omit");
  assert.deepEqual(JSON.parse(options.body), {
    transaction_type: "closed_end", lines: EXAMPLE.lines.map((line) => ({ ...line, lender_paid: "" })),
    lender_credit_estimate: "", lender_credit_final: "", cure_in_credit: "", already_refunded: "", closing_date: EXAMPLE.closingDate,
  });
  assert.equal(ui.result.hidden, false);
  assert.equal(ui.result.scrolled, true);
  assert.deepEqual(ui.result.scrollOptions, { block: "start" });
  assert.equal(document.activeElement, ui.answer);
  assert.equal(ui.answer.focusOptions?.preventScroll, true);
  assert.equal(ui.letter.value, out.letter);
  assert.match(ui.deadline.textContent, /by February 16, 2027,/);
  assert.equal(ui.remind.hidden, false);
  out.refund_deadline_passed = true;
  ui.bill.requestSubmit();
  await ui.bill.pending;
  assert.equal(ui.deadline.textContent, "The 60 days for a refund ended on February 16, 2027.");
  assert.equal(ui.remind.hidden, true);
  delete out.refund_deadline_passed;
  out.could_be_rounding = true; // no date to hold a lender to while the figures may only be rounded
  ui.bill.requestSubmit();
  await ui.bill.pending;
  assert.equal(ui.deadline.textContent, "");
  assert.equal(ui.remind.hidden, true);
  delete out.could_be_rounding;
  out.caveats = ["Existing caveat."];
  out.ask_about = ["Homeowner's insurance", "Prepaid interest"];
  ui.bill.requestSubmit();
  await ui.bill.pending;
  assert.deepEqual(ui.caveats.children.map((li) => li.textContent), [
    "The estimate is blank or $0 for Homeowner's insurance, Prepaid interest. If your Loan Estimate says the same, ask your lender why: a cost it required and knew about should have been there.",
    "Existing caveat.",
  ]);
  delete out.ask_about;
  ui.bill.requestSubmit();
  await ui.bill.pending;
  assert.deepEqual(ui.caveats.children.map((li) => li.textContent), ["Existing caveat."]);

  // The four details fill the letter here and nowhere else.
  const type = (id, value) => { ui[id].value = value; ui[id].input({ target: ui[id] }); };
  type("your-name", "Zed $& Quill");
  type("your-lender", "Zed Bank");
  assert.equal(ui.letter.value, "To: Zed Bank\nLoan number: [Loan number]\n[Property address]\nPlease refund $545.00.\nZed $& Quill");
  type("your-lender", "  ");
  assert.match(ui.letter.value, /^To: \[Lender\]/);
  type("letter", "My own words.");
  type("loan-number", "ZED-123");
  type("property-address", "9 Zed Lane");
  assert.equal(ui.letter.value, "My own words.", "a hand edit is never overwritten by the boxes");
  assert.match(ui["yours-status"].textContent, /no longer change.*replaces your edits/);
  ui.bill.requestSubmit();
  await ui.bill.pending;
  assert.equal(ui.letter.value, "To: [Lender]\nLoan number: ZED-123\n9 Zed Lane\nPlease refund $545.00.\nZed $& Quill");
  assert.equal(ui["yours-status"].textContent, "");
  assert.doesNotMatch(JSON.stringify(fetch.mock.calls.map((call) => call.arguments)), /Zed/i);
  let stored;
  globalThis.sessionStorage = { setItem: (key, value) => { stored = value; } };
  t.after(() => { delete globalThis.sessionStorage; });
  ui.ask.click();
  assert.ok(stored.includes("Appraisal fee") && !/Zed/i.test(stored));

  const fee = ui.rows.querySelector('[data-field="final"]');
  fee.value = "123.45";
  ui.bill.input({ target: fee });
  ui.example.click();
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 7);
  assert.equal(ui.rows.querySelector('[data-field="final"]').value, "123.45");
  ui.bill.requestSubmit();
  fee.value = "222";
  ui.bill.input({ target: fee });
  await ui.bill.pending;
  assert.equal(ui.result.hidden, true, "a late response must not describe newer figures");
  assert.equal(submit.disabled, false);
});

test("credits are filled, and lender-required fees are asked about without guessing", async (t) => {
  const html = await readFile(new URL("../../frontend/check/index.html", import.meta.url), "utf8");
  const ui = page(html);
  ui.bill.append(node("[type=submit]"));
  ui["estimate-pdf"].files = [new Blob(["a"])];
  ui["final-pdf"].files = [new Blob(["b"])];
  globalThis.document = { getElementById: (id) => ui[id], createElement: node };
  globalThis.location = new URL("https://verdict.test/check/");
  t.after(() => { delete globalThis.document; delete globalThis.location; });

  const kinds = ["lender", "listed", "own_choice", "optional"];
  const properties = {
    transaction_type: { enum: ["closed_end"], "x-labels": ["Mortgage"] },
    lines: { items: { properties: { kind: { enum: kinds, "x-labels": kinds, "x-details": kinds } } } },
  };
  const required = (name) => ({ name, kind: "", estimate: "", final: "10.00", ask_required: true });
  const lines = [{ name: "Survey fee", kind: "", estimate: "1", final: "1", ask_provider: true },
    ...["HOA fee", "Inspection", "Chosen by hand", "Removed"].map(required)];
  let credits = { lender_credit_estimate: "500.00", lender_credit_final: "0.00", cure_in_credit: "0.00",
    paid_by_others: ["Appraisal Fee"] };
  let checks = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.pathname.endsWith("/bill-check")) { checks++; return Response.json({ message: "no" }, { status: 422 }); }
    return Response.json(url.pathname.endsWith("/capabilities")
      ? { items: [{ name: "check_closing_bill", input_schema: { properties } }] }
      : { lines, payers_known: true, ...credits });
  });
  const { creditNote } = await import("../../frontend/check/check.js?required");
  await new Promise(setImmediate);
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.confirm; });
  await ui.prefill.click();

  assert.deepEqual([ui["credit-estimate"].value, ui["credit-final"].value, ui.cure.value], ["500.00", "0.00", "0.00"]);
  assert.match(ui["pdf-status"].textContent, /Lender credits were filled.*lower.*Appraisal Fee.*Lender paid/);
  assert.equal(ui.required.hidden, false);
  const ticks = ui["required-list"].querySelectorAll("input");
  assert.equal(ticks.length, 4);
  assert.equal(ui["need-count"].textContent, "Answer the questions above, which cover 5 fees.");
  assert.equal(ui.rows.querySelector(".folded").querySelectorAll(".fee-row").length, 5);
  const rowsBy = () => Object.fromEntries(ui.rows.querySelectorAll(".fee-row")
    .map((row) => [row.querySelector('[data-field="name"]').value, row]));
  const rows = rowsBy();
  const kind = (name) => rows[name].querySelector("select").value;
  assert.equal(kind("Inspection"), "", "nothing is set before the button");
  ticks[0].checked = true; // the lender required the HOA fee
  rows["Chosen by hand"].querySelector("select").value = "lender";
  rows.Removed.remove();
  ui.bill.input({ target: ticks[0] });
  assert.deepEqual(ui["required-list"].querySelectorAll("label").map((label) => label.hidden),
    [false, false, true, true]);
  ui["required-set"].click();
  assert.deepEqual(["HOA fee", "Inspection", "Chosen by hand", "Survey fee"].map(kind), ["", "optional", "lender", ""]);
  assert.match(ui.status.textContent, /^Set the kind of 1 fee\..*your lender required \(1\)/);
  assert.equal(rows["HOA fee"].parent, ui.rows, "a required fee comes out of the fold");
  assert.equal(rows.Inspection.parent.tag, "details");
  assert.equal(document.activeElement, rows["HOA fee"].querySelector("select"));
  assert.equal(ui["need-count"].textContent,
    "Answer the question above, which covers 1 fee. Also, 1 fee needs your answer on its row.");
  assert.equal(ui.required.hidden, true);
  assert.equal(ui.shop.hidden, false, "the other question stays open");

  // Every fee of a question chosen by hand: it no longer holds up the check.
  rows["Survey fee"].querySelector("select").value = "listed";
  ui.bill.input({ target: rows["Survey fee"].querySelector("select") });
  assert.equal(ui.shop.hidden, true);
  await ui.bill.submit({ preventDefault() {} });
  assert.equal(document.activeElement, rows["HOA fee"].querySelector("select"));
  assert.equal(ui["shop-missing"].textContent, "");
  rows["HOA fee"].querySelector("select").value = "lender";
  await ui.bill.submit({ preventDefault() {} });
  assert.equal(checks, 1);
  checks = 0;

  const note = creditNote({ lender_credit_estimate: null, lender_credit_final: "500.00", cure_in_credit: null });
  assert.match(note, /on your Loan Estimate could not be read and is blank/);
  assert.match(note, /part of the lender credit is a refund.*could not be read/);
  assert.match(creditNote({ lender_credit_estimate: "500.00", lender_credit_final: "500.00", cure_in_credit: "200.00" }),
    /marked as a refund\. Other refunds and the closing date/);
  assert.match(creditNote({}), /Loan Estimate and Closing Disclosure could not be read/);

  const moved = { lender_credit_estimate: "500.00", lender_credit_final: "95.00", payers_known: true,
    paid_by_others: ["Survey"] };
  assert.doesNotMatch(creditNote({ ...moved, lines: [{ lender_paid: "405.00" }] }), /lower/);
  assert.match(creditNote({ ...moved, lines: [{ lender_paid: "400.00" }] }), /lower.*Survey.*Lender paid/);
  assert.doesNotMatch(creditNote({ ...moved, paid_by_others: undefined }), /lower/);
  assert.match(creditNote({ ...moved, paid_by_others: undefined, payers_known: false }), /lower.*Lender paid/);
  assert.match(creditNote({ ...moved, lender_paid_left_out: ["Broker Fee"] }), /Not added as lender credit: Broker Fee/);

  credits = { lender_credit_estimate: null, lender_credit_final: null, cure_in_credit: null };
  await ui.prefill.click();
  assert.deepEqual([ui["credit-estimate"].value, ui["credit-final"].value, ui.cure.value], ["", "", ""]);
  assert.match(ui["pdf-status"].textContent, /could not be read and is blank/);

  // A blank is checked as $0, so one unread credit or an unread refund must be typed first.
  const submit = () => ui.bill.submit({ preventDefault() {} });
  const settleRows = () => ui.rows.querySelectorAll("select").forEach((select) => { select.value = "lender"; });
  const type = (id, value) => { ui[id].value = value; ui.bill.input({ target: ui[id] }); };
  const load = async (estimate, final, cure) => {
    credits = { lender_credit_estimate: estimate, lender_credit_final: final, cure_in_credit: cure };
    await ui.prefill.click();
    settleRows();
  };
  await load("500.00", null, "");
  await submit();
  assert.equal(checks, 0);
  assert.equal(document.activeElement, ui["credit-final"]);
  type("credit-final", "0");
  await submit();
  assert.equal(checks, 1);
  type("credit-final", "");
  await submit();
  assert.equal(checks, 1, "emptied again, it is unread again");

  await load("500.00", "500.00", null);
  await submit();
  assert.equal(checks, 1);
  assert.equal(document.activeElement, ui.cure);

  await load(null, null, ""); // neither form printed one: no claim either way
  await submit();
  assert.equal(checks, 2);

  await load("500.00", null, null);
  ui.bill.requestSubmit = () => { ui.bill.pending = submit(); };
  ui.transaction.selectedIndex = 0;
  ui.example.click();
  await ui.bill.pending;
  assert.equal(checks, 3, "the example is not held up by the forms before it");
});

test("the calendar entry is one whole day on the date the refund is due", async () => {
  const { refundReminder } = await import("../../frontend/check/check.js");
  const entry = refundReminder("2027-12-31");
  assert.match(entry, /DTSTART;VALUE=DATE:20271231\r\n/);
  assert.match(entry, /DTEND;VALUE=DATE:20280101\r\n/);
  assert.ok(entry.startsWith("BEGIN:VCALENDAR\r\n") && entry.endsWith("END:VCALENDAR\r\n"));
});

const prefilled = async (t, tag, lines) => {
  const html = await readFile(new URL("../../frontend/check/index.html", import.meta.url), "utf8");
  const ui = page(html);
  ui.bill.append(node("[type=submit]"));
  ui["estimate-pdf"].files = [new Blob(["a"])];
  ui["final-pdf"].files = [new Blob(["b"])];
  globalThis.document = { getElementById: (id) => ui[id], createElement: node };
  globalThis.location = new URL("https://verdict.test/check/");
  t.after(() => { delete globalThis.document; delete globalThis.location; });
  const kinds = ["lender", "listed", "own_choice", "optional", "recording"];
  const properties = {
    transaction_type: { enum: ["closed_end"], "x-labels": ["Mortgage"] },
    lines: { items: { properties: { kind: { enum: kinds, "x-labels": kinds, "x-details": kinds } } } },
  };
  t.mock.method(globalThis, "fetch", async (url) => Response.json(url.pathname.endsWith("/capabilities")
    ? { items: [{ name: "check_closing_bill", input_schema: { properties } }] }
    : { lines, payers_known: true }));
  await import(`../../frontend/check/check.js?${tag}`);
  await new Promise(setImmediate);
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.confirm; });
  await ui.prefill.click();
  return ui;
};
const named = (ui, name) => ui.rows.querySelectorAll(".fee-row")
  .find((row) => row.querySelector('[data-field="name"]').value === name);
const labels = (ui, id) => ui[id].querySelectorAll("span").map((span) => span.textContent);

test("a kind warning set from a question comes out of the closed fold", async (t) => {
  const ui = await prefilled(t, "warning", [
    { name: "Origination fee", kind: "lender", estimate: "100.00", final: "100.00" },
    { name: "Recording fees", kind: "", estimate: "50.00", final: "50.00", ask_provider: true },
    { name: "HOA fee", kind: "", estimate: "10.00", final: "10.00", ask_required: true },
  ]);
  ui["shop-set"].click();
  const recording = named(ui, "Recording fees");
  const fold = ui.rows.querySelector(".folded");
  assert.match(recording.querySelector(".kind-warning").textContent, /recording fee/);
  assert.equal(recording.parent, ui.rows, "a kind warning comes out of the fold");
  assert.ok(ui.rows.children.indexOf(recording) < ui.rows.children.indexOf(fold));
  assert.equal(document.activeElement, ui["required-list"].querySelector("input"),
    "moving a warning must not take the focus");
  assert.match(ui.status.textContent, /1 fee has a name that does not fit the kind: read the note on the row\.$/);
});

test("an unread lender payment is not described as nothing paid", async (t) => {
  const ui = await prefilled(t, "paid", [
    { name: "Courier", kind: "", estimate: "10.00", final: "", lender_paid: null, ask_provider: true },
    { name: "Gift fee", kind: "", estimate: "10.00", final: "", ask_provider: true },
    { name: "Credit report", kind: "", estimate: "10.00", final: "", lender_paid: "25.00", ask_provider: true },
    { name: "Notary", kind: "", estimate: "10.00", final: "", lender_paid: "0.00", ask_provider: true },
  ]);
  assert.deepEqual(labels(ui, "shop-list"), [
    "Courier · $10.00 → not read",
    "Gift fee · $10.00 → nothing paid",
    "Credit report · $10.00 → lender paid",
    "Notary · $10.00 → nothing paid",
  ]);
});

test("when every required fee is ticked, the status only asks for those kinds", async (t) => {
  const ui = await prefilled(t, "required-all", [
    { name: "HOA fee", kind: "", estimate: "10.00", final: "10.00", ask_required: true },
    { name: "Inspection", kind: "", estimate: "20.00", final: "20.00", ask_required: true },
  ]);
  ui["required-list"].querySelectorAll("input").forEach((tick) => { tick.checked = true; });
  ui["required-set"].click();
  assert.equal(ui.status.textContent, "Choose the kind of each fee your lender required (2) on its row.");
});

test("question labels group thousands and leave other amount text as typed", async (t) => {
  const ui = await prefilled(t, "commas", [
    { name: "Survey fee", kind: "", estimate: "1261.00", final: "1261.00", ask_provider: true },
    { name: "Recording fees", kind: "", estimate: "1,261.00", final: "$1261.00", ask_provider: true },
    { name: "Courier", kind: "", estimate: "about 50", final: "12,50", ask_provider: true },
  ]);
  assert.deepEqual(labels(ui, "shop-list"), [
    "Survey fee · $1,261.00 → $1,261.00",
    "Recording fees · $1,261.00 → $1,261.00",
    "Courier · $about 50 → $12,50",
  ]);
  const survey = named(ui, "Survey fee");
  assert.equal(survey.querySelector('[data-field="estimate"]').value, "1261.00");
  assert.equal(survey.querySelector('[data-field="final"]').value, "1261.00");
});

test("result caveats note unread lender credits only while both uploaded credits stay blank", async (t) => {
  const html = await readFile(new URL("../../frontend/check/index.html", import.meta.url), "utf8");
  const ui = page(html);
  ui.bill.append(node("[type=submit]"));
  ui["estimate-pdf"].files = [new Blob(["a"])];
  ui["final-pdf"].files = [new Blob(["b"])];
  globalThis.document = { getElementById: (id) => ui[id], createElement: node };
  globalThis.location = new URL("https://verdict.test/check/");
  globalThis.confirm = () => true;
  t.after(() => { delete globalThis.document; delete globalThis.location; delete globalThis.confirm; });

  const kinds = ["lender", "no_shop", "listed", "recording", "prepaid"];
  const properties = {
    transaction_type: { enum: ["closed_end"], "x-labels": ["Mortgage"] },
    lines: { items: { properties: { kind: { enum: kinds, "x-labels": kinds, "x-details": kinds } } } },
  };
  let credits = {};
  const lines = [{ name: "Origination fee", kind: "lender", estimate: "100.00", final: "100.00" }];
  const askAbout = "The estimate is blank or $0 for Survey fee. If your Loan Estimate says the same, ask your lender why: a cost it required and knew about should have been there.";
  const note = "Your forms' lender credits could not be read, so they count as $0 here. If either form shows a credit, type both under Credits and dates and check again.";
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.pathname.endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", input_schema: { properties } }] });
    }
    if (url.pathname.endsWith("/bill-prefill")) return Response.json({ lines, payers_known: true, ...credits });
    return Response.json({ answer: "No fee limit is exceeded.", reasons: [], ask_about: ["Survey fee"],
      caveats: ["Server caveat."], sources: [] });
  });
  await import("../../frontend/check/check.js?unread-credits");
  await new Promise(setImmediate);

  const submit = () => ui.bill.submit({ preventDefault() {} });
  const upload = async (estimate, final) => {
    credits = { lender_credit_estimate: estimate, lender_credit_final: final };
    await ui.prefill.click();
  };
  const type = (id, value) => { ui[id].value = value; ui.bill.input({ target: ui[id] }); };
  const caveats = () => ui.caveats.children.map((li) => li.textContent);

  await upload(null, null);
  await submit();
  assert.deepEqual(caveats(), [askAbout, note, "Server caveat."]);

  type("credit-estimate", "0");
  await submit();
  assert.deepEqual(caveats(), [askAbout, "Server caveat."]);

  await upload("500.00", null);
  type("credit-final", "0");
  await submit();
  assert.deepEqual(caveats(), [askAbout, "Server caveat."]);

  await upload("", "");
  await submit();
  assert.deepEqual(caveats(), [askAbout, "Server caveat."]);

  await upload(null, null);
  ui.bill.requestSubmit = () => { ui.bill.pending = submit(); };
  ui.transaction.selectedIndex = 0;
  ui.example.click();
  await ui.bill.pending;
  assert.deepEqual(caveats(), [askAbout, "Server caveat."]);
});

test("a lender credit alone can be checked with no fee rows", async (t) => {
  const html = await readFile(new URL("../../frontend/check/index.html", import.meta.url), "utf8");
  const ui = page(html);
  ui.bill.append(node("[type=submit]"));
  globalThis.document = { getElementById: (id) => ui[id], createElement: node };
  globalThis.location = new URL("https://verdict.test/check/");
  globalThis.print = () => {};
  t.after(() => { delete globalThis.document; delete globalThis.location; delete globalThis.print; });

  const kinds = ["lender", "listed"];
  const properties = {
    transaction_type: { enum: ["closed_end"], "x-labels": ["Mortgage"] },
    lines: { items: { properties: { kind: { enum: kinds, "x-labels": kinds, "x-details": kinds } } } },
  };
  const sent = [];
  const letter = "To: [Lender]\nLoan number: [Loan number]\n[Property address]\nPlease refund $500.00.\n[Your name]";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url.pathname.endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", input_schema: { properties } }] });
    }
    sent.push(JSON.parse(init.body));
    return Response.json({
      answer: "Possible refund of $500.00.", owed: "$500.00", owed_minor: 50000,
      reasons: ["Before refunds, lender credits totaled $1,500.00, $500.00 below the $2,000.00 estimate. Section J shows $1,500.00 and the lender paid $0.00 toward specific fees."],
      refund_deadline: null, letter, caveats: ["Server caveat."], sources: [],
      no_increase_allowed: [], ten_percent_group: null, lender_credit_shortfall_minor: 50000,
    });
  });
  await import("../../frontend/check/check.js?credit-alone");
  await new Promise(setImmediate);

  const submit = () => ui.bill.submit({ preventDefault() {} });
  await submit();
  assert.equal(sent.length, 0);
  assert.equal(ui.status.textContent, "Enter a fee or the lender credit on the Loan Estimate.");
  assert.equal(ui.rows.querySelectorAll(".fee-row").length, 1);

  ui["credit-estimate"].value = "0";
  ui.bill.input({ target: ui["credit-estimate"] });
  await submit();
  assert.equal(sent.length, 0);
  assert.equal(ui.status.textContent, "Enter a fee or the lender credit on the Loan Estimate.");

  ui["credit-estimate"].value = "2000";
  ui["credit-final"].value = "1500";
  ui.bill.input({ target: ui["credit-estimate"] });
  await submit();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].lines, []);
  assert.equal(sent[0].lender_credit_estimate, "2000");
  assert.equal(sent[0].lender_credit_final, "1500");
  assert.equal(ui.result.hidden, false);
  assert.equal(ui.result.scrolled, true);
  assert.equal(ui.answer.textContent, "Possible refund of $500.00.");
  assert.equal(ui.letter.value, letter);
  assert.equal(ui["letter-box"].hidden, false);
  assert.deepEqual(ui.caveats.children.map((li) => li.textContent), ["Server caveat."]);
  assert.equal(ui.rows.querySelectorAll(".fee-row").length, 0, "the empty starter row is not put back");
  assert.equal(ui.status.textContent, "");
  assert.doesNotMatch(ui.status.textContent, /kind|fee|warning/i);

  let stored;
  globalThis.sessionStorage = { setItem: (key, value) => { stored = value; } };
  t.after(() => { delete globalThis.sessionStorage; });
  ui.ask.click();
  assert.deepEqual(JSON.parse(stored).lines, []);
  ui.print.click();
});
