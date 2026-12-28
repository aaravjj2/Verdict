// Asking a partner about one made-up sample case. Run: node --test tests/js/partner_case.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { caseReadFrom, isSampleCase, noteFrom, SAMPLE_CASES } from "../../frontend/agent/ask-partner.js";
import { sampleCaseNote as insurerNote } from "../../peers/hazard_insurance/bridge/sample-cases.js";
import { sampleCaseNote as titleNote } from "../../peers/title_escrow/bridge/sample-cases.js";

const REFS = ["SYN-DEMO-0001", "SYN-DEMO-0002", "SYN-DEMO-0003", "SYN-DEMO-0004"];
const bad = ["", "SYN-DEMO-0005", "SYN-B-0001", "syn-demo-0001", "SYN-DEMO-0001 ", "John Smith", "__proto__", "constructor", null, undefined, 1];

test("only the four made-up sample cases can ever be named", () => {
  assert.deepEqual([...SAMPLE_CASES], REFS);
  for (const ref of REFS) assert.equal(isSampleCase(ref), true, ref);
  for (const ref of bad) assert.equal(isSampleCase(ref), false, String(ref));
});

test("each partner answers about a sample case in its own words, and nothing else", () => {
  for (const note of [insurerNote, titleNote]) {
    for (const ref of REFS) {
      const answer = note({ case_ref: ref });
      assert.equal(answer.ok, true);
      assert.equal(answer.case_ref, ref);
      assert.equal(answer.simulated, true);
      assert.ok(answer.statement.length > 20 && answer.statement.length <= 200, answer.statement);
    }
    for (const ref of bad) assert.equal(note({ case_ref: ref }).ok, false, String(ref));
    assert.equal(note(undefined).ok, false);
  }
  assert.match(insurerNote({ case_ref: "SYN-DEMO-0002" }).statement, /not (yet )?answered/i);
  assert.match(insurerNote({ case_ref: "SYN-DEMO-0003" }).statement, /sent/i);
  assert.match(titleNote({ case_ref: "SYN-DEMO-0001" }).statement, /\$900\b[\s\S]*\$1,080\b|\$1,080\b[\s\S]*\$900\b/);
});

test("the case read is picked only when its one required argument is the case", () => {
  const read = { name: "get_sample_case_note", effect: "read", inputSchema: { type: "object", required: ["case_ref"] } };
  assert.equal(caseReadFrom([read]), read);
  assert.equal(caseReadFrom([{ ...read, effect: "irreversible" }]), undefined);
  assert.equal(caseReadFrom([{ ...read, inputSchema: { required: ["case_ref", "amount"] } }]), undefined);
  assert.equal(caseReadFrom([{ ...read, name: "submit_evidence" }]), undefined);
  assert.equal(caseReadFrom("not a list"), undefined);
});

test("a partner's note is accepted only for the case that was asked, and is cut to size", () => {
  const ref = "SYN-DEMO-0001";
  assert.deepEqual(noteFrom({ ok: true, case_ref: ref, statement: "Nothing sent yet." }, ref), "Nothing sent yet.");
  assert.equal(noteFrom({ ok: true, case_ref: ref, statement: "x".repeat(900) }, ref).length, 201);
  for (const odd of [null, "text", {}, { ok: false, case_ref: ref, statement: "s" }, { ok: true, case_ref: "SYN-DEMO-0002", statement: "s" }, { ok: true, case_ref: ref, statement: 7 }]) {
    assert.equal(noteFrom(odd, ref), "");
  }
});

test("both bridges offer the case read to any site and the page says what is sent", async () => {
  for (const peer of ["hazard_insurance", "title_escrow"]) {
    const source = await readFile(new URL(`../../peers/${peer}/bridge/bridge-actions.js`, import.meta.url), "utf8");
    assert.match(source, /get_sample_case_note/);
  }
  const html = await readFile(new URL("../../frontend/agent/index.html", import.meta.url), "utf8");
  assert.doesNotMatch(html, /No case data is sent/);
  assert.match(html, /id="partner-case"/);
});
