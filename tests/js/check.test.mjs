import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const node = (tag) => ({
  tag, children: [], dataset: {}, value: "", files: [], isConnected: true,
  append(...nodes) { this.adopt(nodes.filter((n) => typeof n !== "string")); },
  replaceChildren(...nodes) { this.children = []; this.adopt(nodes); },
  adopt(nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } },
  remove() { this.parent.children = this.parent.children.filter((n) => n !== this); this.isConnected = false; },
  closest(tag) { return this.tag === tag ? this : this.parent?.closest(tag) ?? null; },
  addEventListener(event, handler) { this[event] = handler; },
  dispatchEvent() {},
  focus() { document.activeElement = this; },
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
  assert.deepEqual(outside(), ["Survey fee", "Appraisal fee"]);
  assert.deepEqual(names(fold()), ["Origination fee", "Underwriting fee"]);
  assert.ok(!fold().open);
  assert.equal(fold().querySelector("summary").textContent,
    "2 fees read from your forms. Open to compare them with your forms.");
  assert.equal(ui["need-count"].textContent, "2 fees need your answer.");

  // Answering counts down without moving anything.
  ui["shop-set"].click();
  assert.equal(ui["need-count"].textContent, "1 fee needs your answer.");
  const unread = ui.rows.querySelector("[data-review]");
  unread.value = "500";
  ui.bill.input({ target: unread });
  assert.match(ui["need-count"].textContent, /Nothing is left to answer.*your forms/);
  assert.deepEqual(outside(), ["Survey fee", "Appraisal fee"]);

  // A problem inside the fold opens it before the focus goes there.
  const [select] = fold().querySelectorAll("select");
  select.value = "";
  await ui.bill.requestSubmit();
  assert.equal(fold().open, true);
  assert.equal(document.activeElement, select);
  select.value = "lender";
  fold().open = false;

  await ui.bill.requestSubmit();
  assert.equal(fold().open, true, "a server error that names a folded fee can be found");
  assert.deepEqual(sent[0].lines.map((line) => [line.name, line.kind, line.estimate, line.final]), [
    ["Survey fee", "listed", "", "90.00"], ["Appraisal fee", "lender", "500", "600.00"],
    ["Origination fee", "lender", "100.00", "100.00"], ["Underwriting fee", "lender", "50.00", "50.00"],
  ]);

  ui.paste.value = "Courier fee; 10; 20";
  ui["use-paste"].click();
  assert.equal(ui["need-count"].textContent, "1 fee needs your answer.");
  assert.deepEqual(outside(), ["Survey fee", "Appraisal fee", "Courier fee"], "a pasted fee is not folded");

  const removeFolded = () => fold().querySelectorAll("button")[0].click();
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
  assert.equal(document.activeElement, ui.answer);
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
  assert.equal(fetch.mock.callCount(), 5);
  assert.equal(ui.rows.querySelector('[data-field="final"]').value, "123.45");
  ui.bill.requestSubmit();
  fee.value = "222";
  ui.bill.input({ target: fee });
  await ui.bill.pending;
  assert.equal(ui.result.hidden, true, "a late response must not describe newer figures");
  assert.equal(submit.disabled, false);
});

test("the calendar entry is one whole day on the date the refund is due", async () => {
  const { refundReminder } = await import("../../frontend/check/check.js");
  const entry = refundReminder("2027-12-31");
  assert.match(entry, /DTSTART;VALUE=DATE:20271231\r\n/);
  assert.match(entry, /DTEND;VALUE=DATE:20280101\r\n/);
  assert.ok(entry.startsWith("BEGIN:VCALENDAR\r\n") && entry.endsWith("END:VCALENDAR\r\n"));
});
