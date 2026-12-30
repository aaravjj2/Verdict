import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("the example waits for fee kinds, uses the bill form and protects edits", async (t) => {
  const html = await readFile(new URL("../../frontend/check/index.html", import.meta.url), "utf8");
  assert.match(html, /id="example"[^>]*class="primary"[^>]*disabled>Run example check/);
  const node = (tag) => ({
    tag, children: [], dataset: {}, value: "", files: [],
    append(...nodes) { this.children.push(...nodes.filter((n) => typeof n !== "string")); },
    replaceChildren(...nodes) { this.children = nodes; },
    addEventListener(event, handler) { this[event] = handler; },
    focus() { document.activeElement = this; },
    querySelectorAll(selector) {
      return this.children.flatMap((child) => {
        if (selector === child.tag || (selector === "[data-field]" && child.dataset.field)
          || selector === `[data-field="${child.dataset.field}"]`) return [child];
        return child.querySelectorAll(selector);
      });
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0]; },
  });
  const ui = Object.fromEntries([...html.matchAll(/id="([^"]+)"/g)].map(([, id]) => [id, node(id)]));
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
    lender_credit_estimate: "", lender_credit_final: "", cure_in_credit: "", already_refunded: "", closing_date: "2026-12-18",
  });
  assert.equal(ui.result.hidden, false);
  assert.equal(document.activeElement, ui.answer);
  assert.equal(ui.letter.value, out.letter);
  assert.match(ui.deadline.textContent, /by February 16, 2027,/);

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
  assert.equal(fetch.mock.callCount(), 3);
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
