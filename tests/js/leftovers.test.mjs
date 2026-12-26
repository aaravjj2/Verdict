// Leftovers: new-loan draft retention and retry buttons on failed case reads.
//
// Run: node --test tests/js/leftovers.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const TAG_RE = /<([a-zA-Z][\w-]*)((?:\s+[A-Za-z_:][\w:.-]*(?:\s*=\s*"[^"]*")?)*)\s*\/?>/g;

function parseAttrs(text = "") {
  const attrs = new Map();
  for (const match of text.matchAll(/([A-Za-z_:][\w:.-]*)(?:\s*=\s*"([^"]*)")?/g)) {
    attrs.set(match[1], match[2] ?? "");
  }
  return attrs;
}

function makeElement(tag, attrText, doc) {
  const attrs = parseAttrs(attrText);
  const listeners = {};
  const classes = new Set();
  const element = {
    tagName: tag.toUpperCase(), localName: tag.toLowerCase(), attrs, listeners,
    dataset: {}, value: attrs.get("value") ?? "", textContent: "", hidden: attrs.has("hidden"),
    disabled: attrs.has("disabled"), isConnected: true, focused: false, innerHTML: "", id: attrs.get("id") || "",
    classList: {
      add: (...names) => names.forEach((name) => classes.add(name)),
      remove: (...names) => names.forEach((name) => classes.delete(name)),
      toggle: (name, force) => { const on = force ?? !classes.has(name); if (on) classes.add(name); else classes.delete(name); return on; },
      contains: (name) => classes.has(name),
    },
    addEventListener(type, fn, options = {}) { (listeners[type] ||= []).push({ fn, once: Boolean(options.once) }); },
    removeEventListener(type, fn) { if (listeners[type]) listeners[type] = listeners[type].filter((entry) => entry.fn !== fn); },
    async fire(type, event = {}) {
      const current = [...(listeners[type] || [])];
      for (const entry of current) {
        if (entry.once) this.removeEventListener(type, entry.fn);
        await entry.fn({ currentTarget: this, target: this, preventDefault() {}, ...event });
      }
    },
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    removeAttribute(name) { attrs.delete(name); },
    hasAttribute(name) { return attrs.has(name); },
    focus() { this.focused = true; if (doc) doc.activeElement = this; },
    remove() { this.isConnected = false; if (doc) doc.remove(this); },
    insertAdjacentHTML(_position, html) { this.innerHTML += html; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild(child) { child.isConnected = true; if (doc) doc.add(child); return child; },
    closest() { return null; },
    matches(selector) { return doc ? doc.matches(this, selector) : false; },
  };
  for (const [name, value] of attrs) {
    if (!name.startsWith("data-")) continue;
    const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    element.dataset[key] = value;
  }
  return element;
}

function createDocument() {
  const doc = {
    activeElement: null, elements: [], byId: new Map(), listeners: {},
    documentElement: { dataset: {} }, title: "", retries: [],
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    removeEventListener() {},
    createElement(tag) { return makeElement(tag, "", doc); },
    getElementById(id) { return doc.byId.get(id) || doc.elements.find((el) => el.id === id) || null; },
    add(el) { doc.elements.push(el); if (el.attrs?.has("id")) doc.byId.set(el.attrs.get("id"), el); },
    remove(el) {
      doc.elements = doc.elements.filter((item) => item !== el);
      if (el.attrs?.has("id") && doc.byId.get(el.attrs.get("id")) === el) doc.byId.delete(el.attrs.get("id"));
    },
    matches(el, selector) {
      if (selector.startsWith("#")) return el.attrs?.get("id") === selector.slice(1);
      if (selector.startsWith(".")) return el.classList?.contains(selector.slice(1));
      const attr = /^\[([\w:.-]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (attr) return el.attrs?.has(attr[1]) && (attr[2] === undefined || el.attrs.get(attr[1]) === attr[2]);
      return el.localName === selector.toLowerCase();
    },
    querySelector(selector) { return doc.elements.find((el) => doc.matches(el, selector)) || null; },
    querySelectorAll(selector) {
      if (selector === "[data-retry]") return doc.retries;
      return doc.elements.filter((el) => doc.matches(el, selector));
    },
  };
  const body = makeElement("body", "", doc);
  body.contains = (el) => doc.elements.includes(el);
  doc.body = body;
  const view = makeElement("main", 'id="view"', doc);
  let html = "";
  let viewNodes = [];
  Object.defineProperty(view, "innerHTML", {
    get() { return html; },
    set(value) {
      html = String(value);
      for (const node of viewNodes) { node.isConnected = false; doc.remove(node); }
      viewNodes = [];
      for (const match of html.matchAll(TAG_RE)) {
        const node = makeElement(match[1], match[2] || "", doc);
        viewNodes.push(node);
        doc.add(node);
      }
    },
  });
  doc.elements.push(body, view);
  doc.byId.set("view", view);
  doc.view = view;
  return doc;
}

const bootDoc = createDocument();
globalThis.document = bootDoc;
globalThis.location = { origin: "http://verdict.test", href: "http://verdict.test/app.html", hash: "#/loans/new", replace() {} };
globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false }), scrollTo() {} };
const sessionValues = new Map();
globalThis.sessionStorage = {
  getItem: (key) => sessionValues.get(key) ?? null,
  setItem: (key, value) => sessionValues.set(key, String(value)),
  removeItem: (key) => sessionValues.delete(key),
};
globalThis.requestAnimationFrame = (fn) => { fn?.(); return 1; };
globalThis.CSS = { escape: (value) => value };

const core = await import("../../frontend/shared/ws/core.js");
const { api } = core;
const { viewNewLoan } = await import("../../frontend/shared/ws/screens/newloan.js");
const record = await import("../../frontend/shared/ws/screens/investigation-record.js");
const { wireDisclosureStudio } = await import("../../frontend/shared/ws/screens/disclosure-studio.js");

const source = (path) => readFile(new URL(`../../frontend/${path}`, import.meta.url), "utf8");
const timeoutError = () => Object.assign(new Error("The server did not answer within 30 seconds. Try again."), { status: 408, code: "READ_TIMEOUT" });
const loanData = { loan: { loan_id: "loan-1", version: 1, external_ref: "SYN-1" }, evaluation: { evaluation_id: "eval-1" }, artifacts: [] };

function stubApi(overrides) {
  const original = {};
  for (const key of Object.keys(overrides)) {
    original[key] = api[key];
    api[key] = overrides[key];
  }
  return () => { for (const key of Object.keys(original)) api[key] = original[key]; };
}

function typeField(doc, id, value) {
  const input = doc.querySelector(`#${id}`);
  assert.ok(input, `field ${id} exists`);
  input.value = value;
  for (const entry of [...(input.listeners.input || [])]) entry.fn({ target: input });
}

function typeFee(doc, index, value) {
  const input = doc.querySelector(`[data-fee="${index}"]`);
  assert.ok(input, `fee ${index} exists`);
  input.value = value;
  for (const entry of [...(input.listeners.input || [])]) entry.fn({ target: input });
}

async function submitNewLoan(doc, { saveDraft = false } = {}) {
  const form = doc.querySelector("[data-loan-form]");
  const submitter = doc.querySelector(saveDraft ? "[data-save-draft]" : "[data-create]");
  assert.ok(form, "loan form exists");
  for (const entry of [...(form.listeners.submit || [])]) {
    await entry.fn({ preventDefault() {}, currentTarget: form, submitter });
  }
}

const TYPED = {
  reference: "SYN-ABC-1234", principal: "500000.00", rate: "7.25", payment: "3000.00",
  term: "240", closing: "2027-01-15", issued: "2026-12-20", apr: "7.5",
  financeCharge: "600000.00", amountFinanced: "390000.00",
};

function typeAll(doc, values = TYPED) {
  for (const [id, value] of Object.entries(values)) typeField(doc, id, value);
  typeFee(doc, 0, "1234.56");
}

test("new-loan draft keeps every typed field and fee across navigation, without browser storage", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  core.store.me = { principal_id: "u1", role: "closer", actions: ["loan.create", "loan.edit_draft"] };
  globalThis.location.hash = "#/loans/new";
  await viewNewLoan();
  typeAll(doc);
  core.paint("<div>Another screen</div>");
  await viewNewLoan();
  for (const [id, value] of Object.entries(TYPED)) assert.equal(doc.querySelector(`#${id}`).value, value, id);
  assert.equal(doc.querySelector('[data-fee="0"]').value, "1234.56");
  assert.doesNotMatch(await source("shared/ws/screens/newloan.js"), /\blocalStorage\b|\bsessionStorage\b/);
});

test("a successful new-loan save starts the form fresh, while a failed write keeps typed values", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  core.store.me = { principal_id: "u1", role: "closer", actions: ["loan.create", "loan.edit_draft"] };
  let writes = 0;
  let restore = stubApi({
    createLoan: async () => { writes += 1; return { loan_id: "loan-new", external_ref: TYPED.reference, version: 1 }; },
    portfolio: async () => ({ items: [] }),
  });
  try {
    await viewNewLoan();
    typeField(doc, "principal", TYPED.principal);
    typeFee(doc, 0, "1234.56");
    await submitNewLoan(doc, { saveDraft: true });
    assert.equal(writes, 1);
    await viewNewLoan();
    assert.notEqual(doc.querySelector("#principal").value, TYPED.principal);
    assert.equal(doc.querySelector("#principal").value, "412000.00");
    assert.notEqual(doc.querySelector('[data-fee="0"]').value, "1234.56");
    assert.equal(doc.querySelector('[data-fee="0"]').value, "3500.00");

    // A failed write leaves what was typed in place.
    typeField(doc, "principal", "510000.00");
    restore();
    let failed = 0;
    restore = stubApi({
      createLoan: async () => { failed += 1; throw Object.assign(new Error("The server refused."), { status: 500, code: "SERVER_ERROR" }); },
      portfolio: async () => ({ items: [] }),
    });
    await submitNewLoan(doc, { saveDraft: true });
    assert.equal(failed, 1);
    await viewNewLoan();
    assert.equal(doc.querySelector("#principal").value, "510000.00");

    // Validation errors also keep typed values.
    typeField(doc, "principal", "");
    await submitNewLoan(doc, { saveDraft: true });
    assert.equal(failed, 1, "invalid form was not sent");
    await viewNewLoan();
    assert.equal(doc.querySelector("#principal").value, "");
  } finally { restore(); }
});

test("editing an existing case uses its own fresh draft and never leaks into the new-loan form", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  core.store.me = { principal_id: "u1", role: "closer", actions: ["loan.create", "loan.edit_draft"] };
  const loan = {
    loan_id: "loan-existing", version: 1, external_ref: "SYN-EXIST-1",
    workflow: { next_action: "ENTER_LOAN_ESTIMATE", actionable_by_me: true },
  };
  let saved = 0;
  let restore = stubApi({
    loan: async () => loan,
    saveLoanEstimate: async () => { saved += 1; return { loan_id: loan.loan_id, version: 2 }; },
    createLoan: async () => ({ loan_id: "loan-other", external_ref: "SYN-OTHER", version: 1 }),
  });
  try {
    // Current new-loan form has a typed value.
    await viewNewLoan();
    typeField(doc, "principal", "555000.00");
    typeField(doc, "reference", "SYN-NEW-5555");

    // Existing-case edit starts fresh and does not show the new-loan values.
    await viewNewLoan(loan.loan_id);
    assert.equal(doc.querySelector("#principal").value, "412000.00");
    assert.notEqual(doc.querySelector("#reference").value, "SYN-NEW-5555");
    typeField(doc, "principal", "777000.00");
    typeField(doc, "reference", "SYN-EDIT-7777");

    // Leaving without saving preserves the new-loan draft, not the edit values.
    await viewNewLoan();
    assert.equal(doc.querySelector("#principal").value, "555000.00");
    assert.equal(doc.querySelector("#reference").value, "SYN-NEW-5555");

    // Saving the edit leaves what was typed for the new loan alone.
    await viewNewLoan(loan.loan_id);
    await submitNewLoan(doc);
    assert.equal(saved, 1);
    await viewNewLoan();
    assert.equal(doc.querySelector("#principal").value, "555000.00");
    assert.equal(doc.querySelector("#reference").value, "SYN-NEW-5555");
  } finally { restore(); }
});

test("a failed reconciliations read offers Try again and retries only that read", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  const host = makeElement("section", "data-evals", doc);
  doc.body.appendChild(host);
  const retry = makeElement("button", 'type="button" data-retry', doc);
  doc.retries = [retry];
  let reads = 0;
  const restore = stubApi({
    evaluations: async () => { reads += 1; if (reads === 1) throw timeoutError(); return { items: [] }; },
  });
  try {
    await record.fillEvaluations(loanData);
    assert.match(host.innerHTML, /Try again<\/button>/);
    assert.match(host.innerHTML, /data-retry/);
    await retry.fire("click");
    assert.equal(reads, 2);
    assert.match(host.innerHTML, /No reconciliation has been recorded/);
  } finally { restore(); }
});

test("a failed correction preview read offers Try again and retries only that read", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  const host = makeElement("section", "data-corr-preview", doc);
  doc.body.appendChild(host);
  const retry = makeElement("button", 'type="button" data-retry', doc);
  doc.retries = [retry];
  let reads = 0;
  const restore = stubApi({
    correctionPreview: async () => {
      reads += 1;
      if (reads === 1) throw timeoutError();
      return { expected_version: 1, policy_preview: { changes: [] }, note: "Preview only" };
    },
  });
  try {
    await record.fillCorrectionPreview(loanData);
    assert.match(host.innerHTML, /Try again<\/button>/);
    await retry.fire("click");
    assert.equal(reads, 2);
    assert.match(host.innerHTML, /Impact preview · computed by the server/);
  } finally { restore(); }
});

test("a failed assist read offers Try again and retries the panel without adding a start listener", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  const host = makeElement("section", "data-assist", doc);
  const body = { innerHTML: "" };
  const start = makeElement("button", "data-assist-start", doc);
  host.querySelector = (selector) => selector === "[data-assist-body]" ? body : selector === "[data-assist-start]" ? start : null;
  doc.body.appendChild(host);
  const retry = makeElement("button", 'type="button" data-retry', doc);
  doc.retries = [retry];
  const previousMe = core.store.me;
  core.store.me = { principal_id: "u1", role: "closer", actions: ["agent.read"] };
  let reads = 0;
  const restore = stubApi({
    agentRuns: async () => { reads += 1; if (reads === 1) throw timeoutError(); return { items: [] }; },
  });
  try {
    await record.fillAssist(loanData);
    assert.match(body.innerHTML, /Try again<\/button>/);
    assert.equal(start.listeners.click?.length ?? 0, 1);
    await retry.fire("click");
    assert.equal(reads, 2);
    assert.match(body.innerHTML, /No run has been started/);
    assert.equal(start.listeners.click?.length ?? 0, 1);
  } finally { restore(); core.store.me = previousMe; }
});

test("a role that cannot see run records gets a plain denied line, not a retry", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  const host = makeElement("section", "data-assist", doc);
  const body = { innerHTML: "" };
  host.querySelector = (selector) => selector === "[data-assist-body]" ? body : null;
  doc.body.appendChild(host);
  const retry = makeElement("button", 'type="button" data-retry', doc);
  doc.retries = [retry];
  const previousMe = core.store.me;
  core.store.me = { principal_id: "u1", role: "counterparty", actions: [] };
  const restore = stubApi({ agentRuns: async () => { throw timeoutError(); } });
  try {
    await record.fillAssist(loanData);
    assert.match(body.innerHTML, /Run records are not visible to this role/);
    assert.doesNotMatch(body.innerHTML, /Try again/);
    assert.equal(retry.listeners.click?.length ?? 0, 0);
  } finally { restore(); core.store.me = previousMe; }
});

test("a failed disclosure comparison read offers Try again and retries only the current pair", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  const formListeners = {};
  const first = { value: "a1" }, second = { value: "a2" };
  const status = { textContent: "" }, result = { innerHTML: "", replaceChildren() { this.innerHTML = ""; } };
  const form = {
    elements: { namedItem: (name) => name === "First" ? first : second },
    addEventListener: (type, fn) => { (formListeners[type] ||= []).push(fn); },
    requestSubmit: () => formListeners.submit[0]({ preventDefault() {} }),
  };
  const root = {
    isConnected: true,
    querySelector: (selector) => selector === "form" ? form : selector === "[data-studio-status]" ? status : selector === "[data-studio-result]" ? result : null,
  };
  doc.querySelector = (selector) => selector === "[data-disclosure-studio]" ? root : null;
  doc.elements.push(root);
  const retry = makeElement("button", 'type="button" data-retry', doc);
  doc.retries = [retry];
  const data = {
    loan: { loan_id: "loan-1" },
    artifacts: [
      { artifact_id: "a1", kind: "loan_estimate", mime: "application/pdf", state: "APPLIED", field_count: 2, received_at: "2026-01-02T00:00:00Z", source: "upload:le.pdf" },
      { artifact_id: "a2", kind: "closing_disclosure", mime: "application/pdf", state: "APPLIED", field_count: 2, received_at: "2026-01-01T00:00:00Z", source: "upload:cd.pdf" },
    ],
  };
  let calls = 0;
  const restore = stubApi({
    evidence: async (id) => {
      calls += 1;
      if (calls <= 2) throw timeoutError();
      return {
        artifact_id: id, loan_id: "loan-1", mime: "application/pdf",
        kind: id === "a1" ? "loan_estimate" : "closing_disclosure",
        view_url: `/v1/artifacts/${id}/content?token=x`, fields: [],
      };
    },
  });
  try {
    const selection = {};
    wireDisclosureStudio(data, selection);
    await formListeners.submit[0]({ preventDefault() {} });
    assert.match(result.innerHTML, /Try again<\/button>/);
    assert.equal(calls, 2);
    await retry.fire("click");
    assert.equal(calls, 4);
    assert.match(result.innerHTML, /studio-pdfs/);
    assert.equal(selection.compared, true);
  } finally { restore(); }
});

test("a retry button runs only its own panel's action", async () => {
  const doc = createDocument();
  globalThis.document = doc;
  const first = makeElement("button", 'type="button" data-retry', doc);
  const second = makeElement("button", 'type="button" data-retry', doc);
  const ran = [];
  doc.retries = [first];
  core.wireRetry(() => ran.push("read the panel"));
  doc.retries = [first, second];
  core.wireRetry(() => ran.push("propose"));
  await first.fire("click");
  assert.deepEqual(ran, ["read the panel"]);
  await second.fire("click");
  assert.deepEqual(ran, ["read the panel", "propose"]);
});
