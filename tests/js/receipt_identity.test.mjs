import assert from "node:assert/strict";
import test from "node:test";

// Screen modules read document at import time in the browser; the existing JS
// suite stubs the same surface before importing.
globalThis.document = { addEventListener() {}, querySelector: () => null, documentElement: { dataset: {} } };
const { changeLabel, receiptMarkup, snapshotValue } = await import("../../frontend/shared/ws/presentation.js");

const submission = {
  submission_id: "sub-0123456789abcdef",
  state: "VALIDATED",
  receipt_source: "SERVER_RECORD",
  received_at: "2026-12-15T14:30:00Z",
  fields: { coverage_amount_minor: 1250000, binder_status: "BOUND" },
};

// The visible receipt text as a reader (or an acceptance driver using inner_text)
// sees it: a collapsed <details> body is not part of that text.
const visible = (html) => html
  .replace(/<details[\s\S]*?<\/details>/g, "")
  .replace(/<[^>]+>/g, " ")
  .replace(/\s+/g, " ")
  .trim();

test("a receipt shows its submission id in the visible text", () => {
  for (const detail of [true, false]) {
    const text = visible(receiptMarkup([submission], { detail }));
    assert.match(
      text,
      new RegExp(submission.submission_id),
      `submission id must be visible when detail=${detail}, got: ${text}`,
    );
  }
});

test("the receipt id stays visible alongside the full submission record", () => {
  const html = receiptMarkup([submission]);
  // Full detail must still be offered, but must not be the only place the id lives.
  assert.match(html, /Full submission receipt/);
  assert.match(visible(html), new RegExp(submission.submission_id));
});

test("a change to a fee names the fee", () => {
  assert.equal(changeLabel("disclosures.cd.fees.title_settlement_fee.amount_minor"), "Title Settlement Fee");
  assert.equal(changeLabel("cure_credit_minor"), "Recorded tolerance cure credit");
});

test("a fee's current value is found by its key, so a fresh proposal is not called stale", () => {
  const loan = { snapshot: { cure_credit_minor: 0, disclosures: { cd: { disclosed: { apr_pct: "7.1163" },
    fees: [{ fee_key: "origination_fee", amount_minor: 1 }, { fee_key: "title_settlement_fee", amount_minor: 125000 }] } } } };
  assert.equal(snapshotValue(loan, "disclosures.cd.fees.title_settlement_fee.amount_minor"), 125000);
  assert.equal(snapshotValue(loan, "disclosures.cd.fees.gone.amount_minor"), undefined);
  assert.equal(snapshotValue(loan, "disclosures.cd.disclosed.apr_pct"), "7.1163");
  assert.equal(snapshotValue(loan, "cure_credit_minor"), 0);
  assert.equal(snapshotValue(undefined, "cure_credit_minor"), undefined);
});
