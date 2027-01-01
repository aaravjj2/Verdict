// Unit tests for "See the check catch a mistake" on /agent/.
// Run: node --test tests/js/try_check.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { SiteActions } from "../../frontend/agent/site-actions.js";
import { initTryCheck } from "../../frontend/agent/try-check.js";

const node = (tag) => ({
  tag, children: [], dataset: {}, attributes: {}, textContent: "", value: "", className: "",
  append(...nodes) { this.children.push(...nodes); },
  replaceChildren(...nodes) { this.children = nodes; },
  addEventListener(event, fn) { this[event] = fn; },
  setAttribute(name, value) { this.attributes[name] = value; },
});
const allText = (item) => [item.textContent, ...item.children.map(allText)].join(" ");

function page(t) {
  const buttons = ["correct", "wrong", "swapped", "reason"].map((sample) => Object.assign(node("button"), { dataset: { sample } }));
  const ui = Object.fromEntries(["text", "status", "result", "run"].map((id) => [`#try-check-${id}`, node(id)]));
  const section = { querySelector: (selector) => ui[selector], querySelectorAll: () => buttons };
  const previous = globalThis.document;
  t.after(() => { globalThis.document = previous; });
  globalThis.document = { querySelector: () => section, createElement: node };
  const [text, status, result, run] = Object.values(ui);
  return { correct: buttons[0], wrong: buttons[1], swapped: buttons[2], reason: buttons[3], text, status, result, run };
}

const record = (cure, gap, shortfall = cure) => ({
  case_ref: "SYN-DEMO-0001",
  capability: "explain_tolerance_findings",
  data: {
    evaluation_id: "ev-1",
    amounts: { trid_cure_minor: cure, trid_cure_shortfall_minor: shortfall, finance_charge_understatement_minor: gap },
    findings: [],
  },
});

test("the samples use the live amounts and get the chat's own note", async (t) => {
  const ui = page(t);
  const request = t.mock.method(SiteActions, "request", async () => record(70100, 30200));
  initTryCheck();
  assert.equal(request.mock.callCount(), 0, "nothing is read until the visitor asks");

  await ui.correct.click();
  assert.match(ui.text.value, /\$701\.00.*\$302\.00/);
  assert.equal(ui.result.children[0].className, "figure-check");
  assert.match(ui.status.textContent, /no warning/);

  await ui.wrong.click();
  assert.match(ui.text.value, /\$1,003\.00/);
  assert.match(allText(ui.result), /Do not rely on \$1,003\.00/);
  assert.match(ui.status.textContent, /found a problem/);

  await ui.swapped.click();
  assert.equal(ui.text.value, "You owe the lender $701.00.");
  assert.match(allText(ui.result), /payer the wrong way round/);
  await ui.reason.click();
  assert.equal(ui.text.value, "The lender must credit you $302.00 because the finance charge is too low.");
  assert.match(allText(ui.result), /mix up two amounts/);
  assert.match(ui.status.textContent, /found a problem/);
  assert.equal(request.mock.callCount(), 1);
  assert.deepEqual(request.mock.calls[0].arguments, ["/v1/public/cases/SYN-DEMO-0001/explain_tolerance_findings"]);

  ui.text.value = "<b>$5.00</b>";
  ui.text.input();
  assert.equal(ui.result.children.length, 0);
  await ui.run.click();
  assert.match(allText(ui.result), /Do not rely on \$5\.00/);
  ui.text.value = "Hello";
  await ui.run.click();
  assert.match(ui.status.textContent, /no amount or rate/);
});

test("the wrong sample is never an amount the record holds", async (t) => {
  const ui = page(t);
  t.mock.method(SiteActions, "request", async () => {
    const payload = record(100, 200);
    payload.data.findings = [{ rule_id: "TRID_TEN", amount_minor: 300 }];
    return payload;
  });
  initTryCheck();
  await ui.wrong.click();
  assert.match(ui.text.value, /\$4\.00/);
  assert.match(ui.status.textContent, /found a problem/);
});

for (const [name, shortfall, correct] of [
  ["a recorded credit", 0, /^The required \$701\.00 credit to the buyer is recorded\.$/],
  ["a part-recorded credit", 20100, /^The lender must credit the buyer \$201\.00 before closing\.$/],
]) {
  test(`${name} is described truthfully, and the mistakes are still caught`, async (t) => {
    const ui = page(t);
    t.mock.method(SiteActions, "request", async () => record(70100, 0, shortfall));
    initTryCheck();
    await ui.correct.click();
    assert.match(ui.text.value, correct);
    assert.match(ui.status.textContent, /no warning/);
    await ui.reason.click();
    assert.match(ui.status.textContent, /no amount for that sample/);
    assert.match(ui.text.value, correct);
    for (const button of [ui.wrong, ui.swapped]) {
      await button.click();
      assert.match(ui.status.textContent, /found a problem/);
    }
  });
}

test("a failed read says so, and the next press tries again", async (t) => {
  const ui = page(t);
  const request = t.mock.method(SiteActions, "request", async () => record(70100, 30200));
  request.mock.mockImplementationOnce(async () => { throw new Error("Could not reach the server."); });
  initTryCheck();
  await ui.correct.click();
  assert.match(ui.status.textContent, /Could not read the record\. Could not reach the server\./);
  assert.equal(ui.text.value, "");
  await ui.correct.click();
  assert.equal(ui.result.children.length, 1);
  assert.equal(request.mock.callCount(), 2);
});

test("the page loads the section, and no amount is written into it", async () => {
  const file = (name) => readFile(new URL(`../../frontend/agent/${name}`, import.meta.url), "utf8");
  const html = await file("index.html");
  assert.match(html, /<script type="module" src="\.\/try-check\.js">/);
  assert.match(html, /<label for="try-check-text">/);
  assert.doesNotMatch(html + await file("try-check.js"), /\$\d/);
});

test("#try-check keeps its heading and starts with a closed details", async () => {
  const html = await readFile(new URL("../../frontend/agent/index.html", import.meta.url), "utf8");
  const section = html.match(/<section id="try-check"[\s\S]*?<\/section>/)?.[0] || "";
  assert.match(section, /<h2 id="try-check-heading">See the check catch a mistake<\/h2>/);
  assert.match(section, /<h2 id="try-check-heading">[\s\S]*<details>\s*<summary>Try a right and a wrong answer<\/summary>/);
  assert.doesNotMatch(section, /<details[^>]*\sopen/);
  const inside = section.match(/<details>[\s\S]*<\/details>/)?.[0] || "";
  for (const id of ["text", "run", "status", "result"]) assert.ok(inside.includes(`id="try-check-${id}"`), id);
});
