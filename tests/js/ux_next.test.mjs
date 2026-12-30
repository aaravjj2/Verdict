// The agent page's order, the privacy note at the hand-over, and the fee-kind warning. Run: node --test tests/js/ux_next.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { guessKind, kindWarning } from "../../frontend/check/check.js";

const read = (file) => readFile(new URL(`../../${file}`, import.meta.url), "utf8");

test("the chat comes first on the agent page, and the no-key check is still there", async () => {
  const html = await read("frontend/agent/index.html");
  const at = (id) => html.indexOf(`id="${id}"`);
  for (const id of ["assistant", "guided", "guided-run", "partners", "guided-steps"]) assert.ok(at(id) > 0, id);
  assert.ok(at("assistant") < at("guided"), "chat before guided check");
  assert.match(html, /href="#guided"/, "a visitor without a key is pointed to the guided check at the top");
});

test("the hand-over to the chat says what stays, what is read and what the model gets", async () => {
  const html = await read("frontend/check/index.html");
  const note = html.match(/<p[^>]*id="ask-note"[^>]*>([\s\S]*?)<\/p>/)?.[1].replace(/\s+/g, " ") || "";
  assert.match(note, /this (browser )?tab/i);
  assert.match(note, /Forget my bill/);
  assert.match(note, /server/i);
  assert.match(note, /AI (model|provider)/i);
  assert.match(note, /fee names and letter are not sent/i);
  assert.doesNotMatch(html, /Nothing saved<\/p>/, "say where nothing is saved");
});

test("a warning appears only when the name and the chosen kind disagree, and nothing is chosen for you", () => {
  assert.equal(guessKind("Recording fees"), "recording");
  assert.match(kindWarning("Recording fees", "lender"), /recording/i);
  assert.equal(kindWarning("Recording fees", "recording"), "");
  assert.equal(kindWarning("Recording fees", ""), "");
  assert.equal(kindWarning("Settlement agent fee", "lender"), "", "a name cannot settle whether you could shop");
  assert.equal(kindWarning("", "lender"), "");
});
