import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { FAST_MODEL, FREE_SETUP, offerFreeChat, pickModel } from "../../frontend/agent/free-chat.js";
import { getSelectedByokProfile, loadTabByokSetup } from "../../frontend/agent/runtime/byok.js";
import { isPlaceholderModel } from "../../frontend/agent/runtime/model.js";

const storage = () => {
  const items = new Map();
  return { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => items.set(k, String(v)), removeItem: (k) => items.delete(k) };
};

function page() {
  const button = new EventTarget();
  const box = { hidden: true, querySelector: () => button };
  globalThis.document = { querySelector: (s) => (s === "#free-chat" ? box : null), cookie: "" };
  globalThis.location = { hostname: "verdict.test", origin: "https://verdict.test", hash: "" };
  globalThis.localStorage = storage();
  globalThis.sessionStorage = storage();
  return { box, button };
}

test("the free chat is chosen only by a click, and only without another provider", async () => {
  globalThis.fetch = async () => Response.json({ data: [{ id: FAST_MODEL }] });
  const { box, button } = page();
  let reloads = 0;
  offerFreeChat(() => false, () => { reloads += 1; });
  assert.equal(box.hidden, true, "someone with a key keeps it");

  offerFreeChat(() => true, () => { reloads += 1; });
  assert.equal(box.hidden, false);
  assert.equal(getSelectedByokProfile(), null, "showing the offer saves nothing");

  button.dispatchEvent(new Event("click"));
  button.dispatchEvent(new Event("click"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(reloads, 1);
  const setup = loadTabByokSetup();
  assert.deepEqual([setup.router, setup.model, setup.key], [FREE_SETUP.router, FAST_MODEL, FREE_SETUP.key]);
  assert.equal(isPlaceholderModel(setup.model), false);
});

test("the page may contact the free provider and says where messages go", async () => {
  const config = await readFile(new URL("../../src/mortgage/config.py", import.meta.url), "utf8");
  assert.ok(config.includes(`"${new URL(FREE_SETUP.router).origin}"`));
  const html = await readFile(new URL("../../frontend/agent/index.html", import.meta.url), "utf8");
  assert.match(html, /id="free-chat"[\s\S]{0,400}go to Kilo[\s\S]{0,200}nothing private/);
});

test("when the fast model is gone or Kilo's list fails, Kilo chooses the model", async () => {
  for (const answer of [async () => Response.json({ data: [{ id: "other" }] }), async () => new Response("x", { status: 503 }),
    async () => { throw new TypeError("offline"); }]) {
    globalThis.fetch = answer;
    assert.equal(await pickModel(), FREE_SETUP.model);
  }
});
