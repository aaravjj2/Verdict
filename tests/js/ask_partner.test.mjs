// The keyless "Ask another company" step: which partners it offers, what it may call and what it shows.
// Run: node --test tests/js/ask_partner.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { fieldsFrom, partnersFrom, pickRead } from "../../frontend/agent/ask-partner.js";

const network = JSON.parse(await readFile(new URL("../../frontend/agent/verdict_closing_desk.network.json", import.meta.url), "utf8"));

test("partners come from the published network file, and none means nothing to ask", () => {
  assert.deepEqual(partnersFrom(network).map(({ name, host, base }) => ({ name, host, base })), [
    { name: "Harborline Insurance", host: "localhost:8082", base: "http://localhost:8082/" },
    { name: "Keystone Title & Escrow", host: "[::1]:8083", base: "http://[::1]:8083/" },
  ]);
  assert.deepEqual(partnersFrom({}), []);
  assert.deepEqual(partnersFrom(null), []);
});

test("only a read without required arguments is ever picked", () => {
  const read = { name: "get_requirements", effect: "read", inputSchema: { type: "object" } };
  const write = { name: "submit_evidence", effect: "write" };
  const unlabelled = { name: "mystery" };
  assert.deepEqual(pickRead([write, unlabelled, read]), { read, writes: ["submit_evidence", "mystery"] });
  assert.equal(pickRead([write, unlabelled]).read, undefined);
  assert.equal(pickRead([{ ...read, inputSchema: { required: ["case"] } }]).read, undefined);
  assert.equal(pickRead("not a list").read, undefined);
});

test("a partner's answer is cut to size, and an unexpected shape gives no fields", () => {
  const fields = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`f${i}`, { description: "x".repeat(500), required: "yes" }]));
  const shown = fieldsFrom({ fields });
  assert.equal(shown.length, 12);
  assert.equal(shown[0].about.length, 201);
  assert.equal(shown[0].required, false);
  for (const odd of [null, undefined, "text", {}, { fields: "text" }, { fields: null }]) assert.deepEqual(fieldsFrom(odd), []);
});
