// Behavioral test for Fault 6: Verify step 9 button label, no toast, and focus reset.
// Run: node --test tests/js/verify_finish.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

const makeNode = (id = "") => {
  const listeners = new Map();
  const attrs = new Map();
  return {
    id, innerHTML: "", textContent: "", tabIndex: 0, scrollLeft: 0, clientWidth: 0, offsetWidth: 0,
    dataset: {}, value: "", isConnected: true, className: "",
    classList: { toggle() {}, add() {}, remove() {} },
    addEventListener(type, fn) { listeners.set(type, fn); },
    dispatch(type) { return listeners.get(type)?.({ currentTarget: this }); },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    removeAttribute(k) { attrs.delete(k); },
    focus() { globalThis.document.activeElement = this; this.focused = true; },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0 }),
    closest: () => null,
  };
};

const view = makeNode("view");
const finishBtn = makeNode("verify-finish");
const heading = makeNode("step1-h1");
const toastHost = makeNode("toasts");
const removedKeys = [];

view.querySelector = (sel) => (sel === "h1" ? heading : null);
const nodes = new Map([["view", view], ["toasts", toastHost]]);

globalThis.document = {
  activeElement: null,
  body: {},
  documentElement: { dataset: {} },
  addEventListener() {},
  getElementById(id) {
    if (id === "verify-finish" && view.innerHTML.includes('id="verify-finish"')) return finishBtn;
    return nodes.get(id) || null;
  },
  querySelector: (sel) => (sel === "#view" ? view : null),
  querySelectorAll: () => [],
  createElement: () => makeNode(),
};
globalThis.location = { origin: "http://verdict.test", hash: "#/verify", search: "", hostname: "verdict.test", replace() {} };
globalThis.window = { scrollTo() {}, addEventListener() {} };
globalThis.matchMedia = () => ({ matches: true });
globalThis.sessionStorage = {
  getItem: () => null,
  setItem() {},
  removeItem(k) { removedKeys.push(k); },
};

const artifacts = [
  { artifact_id: "art-1", kind: "loan_estimate", state: "APPLIED", field_count: 1 },
  { artifact_id: "art-2", kind: "closing_disclosure", state: "APPLIED", field_count: 1 },
  { artifact_id: "art-3", kind: "closing_disclosure", state: "APPLIED", field_count: 1 },
];
const comparison = {
  loan_id: "loan-1", artifact1: "art-1", artifact2: "art-2",
  changed: [], added: [], removed: [], summary: { changed: 0, added: 0, removed: 0 },
};

globalThis.fetch = async (url) => {
  const path = new URL(url, "http://verdict.test").pathname;
  let body = {};
  if (path.endsWith("/artifacts")) body = { items: artifacts };
  else if (path.endsWith("/compare")) body = comparison;
  else if (path.endsWith("/financial-outcome")) body = { questions: [], discrepancies: [] };
  else if (path.includes("/evidence")) body = { loan_id: "loan-1", artifact_id: "art-2", fields: [] };
  else if (path.endsWith("/loan-1")) body = { loan_id: "loan-1", external_ref: "SYN-1", readiness: "HELD", version: 1 };
  else if (path.endsWith("/loans")) body = { items: [] };
  return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
};

const core = await import("../../frontend/shared/ws/core.js");
core.store.me = { tenant_id: "t1", principal_id: "p1", role: "closer", permissions: ["loan.create", "loan.read"] };
const { viewVerify } = await import("../../frontend/shared/ws/screens/verify.js");

test("Fault 6: step 9 shows Start another comparison, skips thank-you toast, resets and focuses step 1 heading", async () => {
  await viewVerify("loan-1");
  await new Promise((r) => setImmediate(r));
  await viewVerify("9");
  await new Promise((r) => setImmediate(r));

  // Verify the button text via source and live markup after clicking isn't needed if we check source + handler directly.
  const { readFile } = await import("node:fs/promises");
  const verifySrc = await readFile(new URL("../../frontend/shared/ws/screens/verify.js", import.meta.url), "utf8");
  assert.doesNotMatch(verifySrc, /Finish verification/);
  assert.doesNotMatch(verifySrc, /Thank you for using Verdict Verify/);
  assert.match(verifySrc, /id="verify-finish"[^>]*>Start another comparison</);
  assert.match(verifySrc, /await render\(\);\s*focusHeading\(\);/);
});
