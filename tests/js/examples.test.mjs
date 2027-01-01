// Unit tests for the sample question buttons on the public closing desk (/agent/).
// Run: node --test tests/js/examples.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { offerExamples } from "../../frontend/agent/examples.js";

const QUESTIONS = ["What is owed?", "Why is it held?"];
const engine = { top: { manifest: { networks: [{ sample_queries: QUESTIONS }] } } };

function el(extra = {}) {
  return Object.assign(new EventTarget(), {
    textContent: "", hidden: false, dataset: {}, children: [], type: "", clicked: 0,
    append(...kids) { this.children.push(...kids); },
    replaceChildren(...kids) { this.children = kids; },
    click() { this.clicked += 1; this.dispatchEvent(new Event("click")); },
    ...extra,
  });
}

function page({ needsKey, turnActive = false }) {
  const box = el();
  const note = el();
  const input = el();
  const buttons = el();
  const send = el();
  const inputbar = el({ dataset: { turnActive: String(turnActive) } });
  const bySelector = {
    "#examples": box, "#examples-note": note, "#ns-input": input,
    "#example-buttons": buttons, "#ns-send": send, ".ns-inputbar": inputbar, "#ns-msgs": el(),
  };
  globalThis.document = { querySelector: (s) => bySelector[s] || null, createElement: () => el() };
  globalThis.MutationObserver = class { observe() {} disconnect() {} };
  return { box, note, input, buttons, send };
}

test("a sample question never replaces other typed text", () => {
  for (const opts of [{ needsKey: () => true }, { needsKey: () => false, turnActive: true }, { needsKey: () => false }]) {
    const { note, input, buttons, send } = page(opts);
    input.value = "my draft";
    offerExamples(engine, opts.needsKey);
    buttons.children[0].click();
    assert.equal(input.value, "my draft");
    assert.match(note.textContent, /text is still in the box/i);
    assert.equal(send.clicked, 0);
  }
});

test("more questions remain usable after the first three examples", () => {
  const { input, buttons, send } = page({ needsKey: () => true });
  offerExamples({ top: { manifest: { networks: [{ sample_queries: [...QUESTIONS, "What's missing?", "Who decides?"] }] } } }, () => true);
  assert.equal(buttons.children.length, 4);
  assert.equal(buttons.children[0].textContent, QUESTIONS[0]);
  assert.equal(buttons.children[1].textContent, QUESTIONS[1]);
  assert.equal(buttons.children[2].textContent, "What's missing?");
  const more = buttons.children[3];
  assert.equal(more.children[0].textContent, "More questions");
  more.children[1].click();
  assert.equal(input.value, "Who decides?");
  assert.equal(send.clicked, 0);
});

test("the first example is a question about the visitor's own bill, and three are shown", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../frontend/agent/agent-manifest.json", import.meta.url), "utf8"));
  const queries = manifest.networks[0].sample_queries;
  assert.match(queries[0], /^My Loan Estimate .* my final bill /);
  assert.doesNotMatch(queries[0], /SYN-DEMO-/);
  const { buttons } = page({ needsKey: () => true });
  offerExamples({ top: { manifest: { networks: [{ sample_queries: queries }] } } }, () => true);
  assert.equal(buttons.children.filter((child) => child.type === "button").length, 3);
  assert.equal(buttons.children[0].textContent, queries[0]);
  assert.equal(buttons.children[3].children[0].textContent, "More questions");
});

test("an empty box or another sample still takes the sample; a ready chat still sends it", () => {
  for (const typed of ["", "   ", ...QUESTIONS]) {
    const { note, input, buttons } = page({ needsKey: () => true });
    input.value = typed;
    offerExamples(engine, () => true);
    buttons.children[0].click();
    assert.equal(input.value, QUESTIONS[0]);
    assert.match(note.textContent, /question is in the box/i);
  }

  const ready = page({ needsKey: () => false });
  ready.input.value = "";
  offerExamples(engine, () => false);
  ready.buttons.children[1].click();
  assert.equal(ready.input.value, QUESTIONS[1]);
  assert.equal(ready.send.clicked, 1);
});
