// Where the focus goes when the screen is replaced.
// Run: node --test tests/js/focus.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

const element = (extra = {}) => ({ focus() { document.activeElement = this; }, ...extra });
const body = element();
const heading = element();
const view = element({ querySelector: () => heading });
let dialog = null;
globalThis.document = {
  body, activeElement: body, title: "", documentElement: { dataset: {} },
  getElementById: () => view, querySelector: () => dialog, querySelectorAll: () => [],
};

const { focusScreen, mountShell, setRoute } = await import("../../frontend/shared/ws/core.js");

test("navigation focuses the heading only when nothing else has taken the focus", () => {
  const link = element(), input = element();
  for (const [active, from, moved] of [[body, body, true], [link, link, true], [view, body, true], [input, body, false]]) {
    document.activeElement = active;
    focusScreen(from);
    assert.equal(document.activeElement === heading, moved);
  }
  dialog = {};
  document.activeElement = body;
  focusScreen(body);
  assert.equal(document.activeElement, body);
});

test("the page title names the screen or case tab", () => {
  setRoute("verify");
  assert.match(document.title, /^Verify Documents ·/);
  setRoute("loan", "history");
  assert.match(document.title, /^Review package ·/);
  setRoute("loan", "nonsense");
  assert.match(document.title, /^Findings ·/);
});

test("a finding control is found again by its data attributes and position", async () => {
  globalThis.CSS = { escape: (value) => value };
  const button = () => ({ localName: "button", attributes: [{ name: "data-finding", value: "f1" }] });
  let drawn = [button(), button()];
  document.querySelectorAll = (selector) => (selector === 'button[data-finding="f1"]' ? drawn : []);
  document.addEventListener = () => {};
  const { sameControl } = await import("../../frontend/shared/ws/screens/investigation.js");
  const again = sameControl(drawn[1]);
  drawn = [button(), button()];
  assert.equal(again(), drawn[1]);
  drawn = [];
  assert.equal(again(), null);
  assert.equal(sameControl({ localName: "summary", attributes: [] }), null);
});

test("mountShell links back to the public site in both the rail foot and the masthead account area", async () => {
  const app = element({ innerHTML: "", querySelector: () => null });
  const prevGet = document.getElementById;
  const prevAll = document.querySelectorAll;
  document.getElementById = (id) => (id === "app" ? app : view);
  document.querySelectorAll = () => [];
  try {
    mountShell();
    assert.match(app.innerHTML, /class="rail__foot"[\s\S]*?<a href="\.\/" class="linkish">Public site<\/a>\s*<button type="button" class="linkish" data-signout>Sign out<\/button>/);
    assert.match(app.innerHTML, /<footer class="stage__public"><a href="\.\/" class="linkish">Public site<\/a>/);

    document.documentElement.dataset.composition = "ledger";
    const { mountShell: mountLedger } = await import("../../frontend/shared/ws/core.js?ledger");
    mountLedger();
    assert.match(app.innerHTML, /class="mast__account"[\s\S]*?<a href="\.\/" class="linkish">Public site<\/a><button type="button" class="linkish" data-signout>Sign out<\/button>/);
  } finally {
    delete document.documentElement.dataset.composition;
    document.getElementById = prevGet;
    document.querySelectorAll = prevAll;
  }
});
