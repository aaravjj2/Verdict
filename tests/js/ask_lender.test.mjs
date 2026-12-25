// The partners' "Ask Verdict what it needs" step: what it makes of Verdict's answers.
// Run: node --test tests/js/ask_lender.test.mjs

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

import { waitingFor } from "../../peers/hazard_insurance/js/ask-lender.js";

const answer = (caseRef, ...outstanding) => ({ data: { case_ref: caseRef, outstanding } });

test("only cases that wait for this company are listed, once each", () => {
  const finding = { source: "finding", kind: "INSURANCE_BINDER", summary: "evidence missing" };
  const answers = [answer("A", finding), answer("B", { source: "task", kind: "INSURANCE_BINDER", summary: null }, finding),
    answer("C", { source: "finding", kind: "TITLE_FEE_REVISION", summary: "fee" }), answer("D")];
  assert.deepEqual(waitingFor(answers, "INSURANCE_BINDER"), [
    { caseRef: "A", why: "evidence missing", asked: false }, { caseRef: "B", why: "evidence missing", asked: true }]);
});

test("odd answers are ignored and long text is cut", () => {
  for (const odd of [null, "text", {}, { data: null }, { data: { outstanding: "x" } }, answer("A", null)]) {
    assert.deepEqual(waitingFor([odd], "K"), []);
  }
  assert.equal(waitingFor([answer("A", { kind: "K", summary: "x".repeat(900) })], "K")[0].why.length, 201);
});

test("each partner's own agent may ask Verdict's agent, and nobody else", async () => {
  const read = (path) => readFile(new URL(`../../${path}`, import.meta.url), "utf8");
  const files = (await readdir(new URL("../../frontend/agent/runtime/", import.meta.url), { recursive: true, withFileTypes: true }))
    .filter((f) => f.isFile()).map((f) => `${f.parentPath}/${f.name}`.split("/agent/runtime/")[1]);
  for (const [site, network] of [["hazard_insurance", "hazard_insurance_desk"], ["title_escrow", "title_escrow_desk"]]) {
    const manifest = JSON.parse(await read(`peers/${site}/agent-manifest.json`));
    assert.deepEqual([manifest.allowed_peers, manifest.peer_policy.mode], [["http://127.0.0.1:8010"], "closed"]);
    const { tools } = JSON.parse(await read(`peers/${site}/${network}.network.json`));
    assert.deepEqual(tools.flatMap((agent) => agent.tools), ["http://127.0.0.1:8010/agent/verdict_closing_desk"]);
    // Loading another site's network needs the same limits, strict checks and runtime as /agent/.
    assert.equal(await read(`peers/${site}/js/partners.js`), await read("frontend/agent/partners.js"));
    assert.equal(await read(`peers/${site}/js/spec-guard.js`), await read("frontend/workspace/js/agent/spec-guard.js"));
    assert.equal(await read(`peers/${site}/js/answers.js`), await read("frontend/workspace/js/agent/answers.js"));
    const page = await read(`peers/${site}/site.js`);
    for (const call of ["guardFetch(", "guardCompile(", "limitPartners(", "watchAnswers("]) assert.ok(page.includes(call), `${site}: ${call}`);
    for (const file of files) assert.equal(await read(`peers/${site}/runtime/${file}`), await read(`frontend/agent/runtime/${file}`), file);
  }
});

test("both partner sites carry the same step", async () => {
  const [a, b] = await Promise.all(["hazard_insurance", "title_escrow"].map((site) =>
    readFile(new URL(`../../peers/${site}/js/ask-lender.js`, import.meta.url), "utf8")));
  assert.equal(a, b);
});
