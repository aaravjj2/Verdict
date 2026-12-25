import assert from "node:assert/strict";
import test from "node:test";
import { sampleLines, samplePdf } from "../../frontend/shared/ws/sample-pdf.js";

const fees = (lines) => Object.fromEntries(lines.filter((l) => l.startsWith("Fee: ")).map((l) => l.slice(5).split(" | ")).map((f) => [f[0], Number(f[3])]));

test("the samples tell one story: a new fee and two raised fees, then a revision without them", () => {
  const estimate = fees(sampleLines("loan_estimate", 1, "SYN-X-1"));
  const first = fees(sampleLines("closing_disclosure", 1, "SYN-X-1"));
  const revised = fees(sampleLines("closing_disclosure", 2, "SYN-X-1"));
  assert.equal(estimate.processing_fee, undefined);
  assert.equal(first.processing_fee, 49500);
  assert.equal(first.title_lenders_policy + first.title_settlement_fee - estimate.title_lenders_policy - estimate.title_settlement_fee, 38000);
  assert.deepEqual(revised, estimate);
});

test("a sample is a well-formed PDF for the case in use, whatever its reference contains", async () => {
  const file = samplePdf("closing_disclosure", 1, "SYN-(A)\\1");
  assert.equal(file.name, "sample-closing-disclosure-r1.pdf");
  const text = await file.text();
  assert.ok(text.includes("(Loan reference: SYN-\\(A\\)\\\\1) Tj"));
  const start = Number(text.match(/startxref\n(\d+)/)[1]);
  assert.ok(text.slice(start).startsWith("xref\n"));
  for (const [i, m] of [...text.slice(start).matchAll(/^(\d{10}) 00000 n /gm)].entries()) {
    assert.ok(text.slice(Number(m[1])).startsWith(`${i + 1} 0 obj`));
  }
});
