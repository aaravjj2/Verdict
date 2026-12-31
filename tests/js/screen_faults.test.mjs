// Screen faults from the third audit: raw validation text, late redraws, dropped focus, partial counts.
//
// Run: node --test tests/js/screen_faults.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const element = () => {
  const attrs = new Map(), listeners = {};
  return { value: "", innerHTML: "", textContent: "", hidden: false, disabled: false, dataset: {}, focused: false, attrs, listeners,
    classList: { toggle() {} }, addEventListener: (type, fn) => { listeners[type] = fn; }, focus() { this.focused = true; },
    setAttribute: (name, value) => attrs.set(name, String(value)), getAttribute: (name) => attrs.get(name) ?? null,
    removeAttribute: (name) => attrs.delete(name), hasAttribute: (name) => attrs.has(name),
    querySelector: () => null, querySelectorAll: () => [] };
};
const nodes = new Map();
const byId = (id) => { if (!nodes.has(id)) nodes.set(id, element()); return nodes.get(id); };
const view = byId("view");
globalThis.document = { addEventListener() {}, querySelector: (selector) => (selector === "[data-filters]" ? {} : null), querySelectorAll: () => [], getElementById: byId,
  createElement: () => ({ set textContent(value) { this.innerHTML = String(value); } }), documentElement: { dataset: {} }, activeElement: null, body: {} };
globalThis.location = { origin: "http://verdict.test", hash: "#/loans", search: "?tab=invite", hostname: "verdict.test", replace() {} };
globalThis.window = { scrollTo() {}, addEventListener() {} };
globalThis.matchMedia = () => ({ matches: true });
let answer = () => [200, { items: [] }];
globalThis.fetch = async (url, options) => {
  const [status, body] = await answer(new URL(url, location.origin).pathname, options);
  return { ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body };
};
const source = (path) => readFile(new URL(`../../frontend/${path}`, import.meta.url), "utf8");
const core = await import("../../frontend/shared/ws/core.js");

test("a late list does not replace the screen the person moved to", async () => {
  const { viewPortfolio } = await import("../../frontend/shared/ws/screens/portfolio.js");
  let release;
  answer = () => new Promise((done) => { release = done; });
  core.setRoute("loans");
  const late = viewPortfolio();
  await new Promise((done) => setImmediate(done));
  core.setRoute("settings");
  view.innerHTML = "PEOPLE";
  release([200, { items: [] }]);
  await late;
  assert.equal(view.innerHTML, "PEOPLE");
  // Nor may a redraw asked for after leaving, such as a dialog that finishes late.
  answer = () => [200, { items: [] }];
  for (const [file, name] of [["portfolio", "viewPortfolio"], ["activity", "viewActivity"], ["settings", "viewSettings"],
    ["approvals", "viewApprovals"], ["overview", "viewOverview"], ["tasks", "viewTasks"]]) {
    core.setRoute("loan");
    await (await import(`../../frontend/shared/ws/screens/${file}.js`))[name]();
    assert.equal(view.innerHTML, "PEOPLE", name);
  }
});

test("counts and order say when they cover only the loaded cases", async () => {
  const { viewPortfolio } = await import("../../frontend/shared/ws/screens/portfolio.js");
  const loan = { loan_id: "l1", external_ref: "SYN-1", readiness: "HELD", version: 1 };
  core.setRoute("loans");
  answer = () => [200, { items: [loan], next_cursor: "more" }];
  await viewPortfolio();
  assert.match(view.innerHTML, /<b>1<\/b> matching in the first 1 loaded/);
  assert.match(view.innerHTML, /Blockers first in the first 1 loaded/);
  answer = () => [200, { items: [loan] }];
  await viewPortfolio();
  assert.doesNotMatch(view.innerHTML, /in the first/);
});

test("a working button is marked without being disabled, and a second press is refused", () => {
  const button = element();
  const release = core.working(button);
  assert.equal(button.disabled, false);
  assert.equal(button.getAttribute("aria-disabled"), "true");
  assert.equal(core.working(button), null);
  release();
  assert.equal(button.getAttribute("aria-disabled"), null);
});

test("no screen disables the button that was pressed while it works", async () => {
  for (const file of ["newloan", "evidence-agent", "investigation", "verify", "tasks", "portfolio"]) {
    const text = await source(`shared/ws/screens/${file}.js`);
    assert.doesNotMatch(text, /\b(button|retry|stop|btn)\.disabled = true/, file);
    assert.doesNotMatch(text, /function runBusy/, file);
  }
});

test("a used case reference is marked on its field", async () => {
  assert.match(await source("shared/ws/screens/newloan.js"), /LOAN_REF_EXISTS"\) \{\s*setError\("reference"/);
});

test("a stale page asks the server not to act on someone who has joined", async () => {
  const settings = await source("shared/ws/screens/settings.js");
  assert.match(settings, /expect_unregistered/);
  assert.match(settings, /ALREADY_JOINED/);
});

test("a mistyped user ID or invitation code gets plain words", async () => {
  answer = (path) => [422, { code: "INVALID_REQUEST", message: path.endsWith("/accept")
    ? "request failed schema validation: invitation_code: String should match pattern '^invite_'"
    : "request failed schema validation: subject: String should match pattern '^[A-Za-z]'" }];
  await import("../../frontend/auth.js");
  const form = byId("signin-form");
  const button = element();
  form.querySelector = (selector) => (selector.startsWith("button") ? button : null);
  byId("tenant_id").value = "org-x";
  byId("subject").value = "Casey Closer";
  byId("passphrase").value = "wrong passphrase here";
  await form.listeners.submit({ preventDefault() {}, target: form });
  assert.match(byId("subject-error").textContent, /A User ID uses letters, numbers and \. _ @ - with no spaces/);
  assert.equal(byId("subject").getAttribute("aria-invalid"), "true");
  assert.equal(byId("subject").focused, true);
  assert.match(byId("form-error").innerHTML, /Check the User ID/);
  assert.doesNotMatch(byId("form-error").innerHTML, /schema|pattern/);

  const invite = byId("invite-form");
  invite.querySelector = form.querySelector;
  byId("invitation_code").value = "invite_short";
  byId("new_passphrase").value = "synthetic passphrase ok";
  await invite.listeners.submit({ preventDefault() {}, target: invite });
  assert.match(byId("invite-error").innerHTML, /That code is not valid/);
  assert.doesNotMatch(byId("invite-error").innerHTML, /schema|pattern/);
});

test("a rejected invitation puts focus back on the code and the button keeps its words", async () => {
  await import("../../frontend/auth.js");
  const invite = byId("invite-form");
  const button = element();
  button.textContent = "Accept and enter the workspace";
  invite.querySelector = (selector) => (selector.startsWith("button") ? button : null);
  byId("invitation_code").value = "invite_short";
  byId("new_passphrase").value = "synthetic passphrase ok";
  const branches = [
    () => [410, { code: "INVITATION_EXPIRED", message: "expired" }],
    () => [401, { code: "INVITATION_INVALID", message: "no" }],
    () => [422, { code: "INVALID_REQUEST", message: "invitation_code: String should match pattern '^invite_'" }],
    () => { throw new Error("offline"); },
    () => [500, { code: "OTHER", message: "nope" }],
  ];
  for (const branch of branches) {
    answer = branch;
    byId("invitation_code").focused = false;
    await invite.listeners.submit({ preventDefault() {}, target: invite });
    assert.equal(byId("invitation_code").focused, true);
    assert.equal(button.textContent, "Accept and enter the workspace"); // it once came back as "Sign in"
  }
});

test("each field of the counterparty form has its own place for an error", async () => {
  const { viewTask } = await import("../../frontend/shared/ws/screens/tasks.js");
  core.store.me = { principal_id: "usr-peer", role: "insurance_peer", actions: ["task.read_assigned"], peer: true };
  core.setRoute("task");
  answer = () => [200, { task_id: "t1", kind: "INSURANCE_BINDER", state: "INVITED", expires_at: "2027-01-01T00:00:00Z" }];
  await viewTask("t1");
  assert.match(view.innerHTML, /aria-describedby="tf-coverage_amount_minor-hint tf-coverage_amount_minor-error"/);
  assert.match(view.innerHTML, /<span class="error" id="tf-coverage_amount_minor-error"><\/span>/);
});
