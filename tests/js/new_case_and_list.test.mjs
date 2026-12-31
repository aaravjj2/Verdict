// New-case submit, a save finished after leaving, portfolio load-more, and admin setup wording.
//
// Run: node --test tests/js/new_case_and_list.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

function parseAttrs(text = "") {
  const attrs = new Map();
  for (const match of text.matchAll(/([A-Za-z_:][\w:.-]*)(?:\s*=\s*"([^"]*)")?/g)) {
    attrs.set(match[1], match[2] ?? "");
  }
  return attrs;
}

function matchesSimple(el, selector) {
  const parts = selector.match(/:not\([^)]+\)|\[[^\]]+\]|[.#]?[A-Za-z_][\w-]*|\*/g) || [];
  if (!parts.length) return false;
  for (const part of parts) {
    if (part === "*") continue;
    if (part.startsWith("#")) { if (el.id !== part.slice(1)) return false; continue; }
    if (part.startsWith(".")) { if (!el.classList.contains(part.slice(1))) return false; continue; }
    if (part.startsWith(":not(")) {
      if (matchesSimple(el, part.slice(5, -1))) return false;
      continue;
    }
    if (part.startsWith("[")) {
      const attr = /^\[([\w:.-]+)(?:([*^$]?=)"([^"]*)")?\]$/.exec(part);
      if (!attr || !el.attrs.has(attr[1])) return false;
      const value = el.attrs.get(attr[1]);
      if (attr[2] === "=" && value !== attr[3]) return false;
      if (attr[2] === "*=" && !String(value).includes(attr[3])) return false;
      continue;
    }
    if (el.localName !== part.toLowerCase()) return false;
  }
  return true;
}

function matches(el, selector) {
  return selector.split(",").some((part) => {
    const steps = part.trim().split(/\s+/);
    if (!matchesSimple(el, steps[steps.length - 1])) return false;
    let node = el.parentNode;
    for (let i = steps.length - 2; i >= 0; i -= 1) {
      while (node && !matchesSimple(node, steps[i])) node = node.parentNode;
      if (!node) return false;
      node = node.parentNode;
    }
    return true;
  });
}

function makeElement(tag, attrText, doc) {
  const attrs = parseAttrs(attrText);
  const listeners = {};
  const classes = new Set((attrs.get("class") || "").split(/\s+/).filter(Boolean));
  const children = [];
  const element = {
    tagName: tag.toUpperCase(), localName: tag.toLowerCase(), attrs, listeners, children,
    dataset: {}, value: attrs.get("value") ?? "", textContent: "", hidden: attrs.has("hidden"),
    disabled: attrs.has("disabled"), isConnected: true, focused: false, innerHTML: "", id: attrs.get("id") || "",
    parentNode: null, open: attrs.has("open"),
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
      if (type === "click" && this.localName === "button" && (this.getAttribute("type") || "submit") === "submit") {
        const form = this.closest("[data-loan-form], [data-filters], form");
        if (form) await form.fire("submit", { submitter: this });
      }
    },
    setAttribute(name, value) { attrs.set(name, String(value)); if (name === "id") this.id = String(value); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    removeAttribute(name) { attrs.delete(name); },
    hasAttribute(name) { return attrs.has(name); },
    focus() { this.focused = true; if (doc) doc.activeElement = this; },
    remove() { this.isConnected = false; this.parentNode?.children.splice(this.parentNode.children.indexOf(this), 1); if (doc) doc.remove(this); },
    insertAdjacentHTML(_position, html) { this.innerHTML += html; },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
    querySelectorAll(selector) {
      const found = [];
      const walk = (node) => { for (const child of node.children) { if (matches(child, selector)) found.push(child); walk(child); } };
      walk(this);
      return found;
    },
    appendChild(child) { child.parentNode = this; child.isConnected = this.isConnected; this.children.push(child); if (doc) doc.add(child); return child; },
    closest(selector) { let node = this; while (node) { if (matches(node, selector)) return node; node = node.parentNode; } return null; },
    matches(selector) { return matches(this, selector); },
    contains(node) { let current = node; while (current) { if (current === this) return true; current = current.parentNode; } return false; },
  };
  if (element.localName === "select") {
    Object.defineProperty(element, "value", {
      get() { return this._value ?? this.querySelector("option[selected]")?.getAttribute("value") ?? this.querySelector("option")?.getAttribute("value") ?? ""; },
      set(value) { this._value = String(value); },
    });
  }
  for (const [name, value] of attrs) {
    if (!name.startsWith("data-")) continue;
    const key = name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    element.dataset[key] = value;
  }
  Object.defineProperty(element, "innerHTML", {
    get() { return this._html || ""; },
    set(value) {
      this._html = String(value);
      for (const child of [...this.children]) child.remove();
      parseInto(this, this._html, doc);
    },
  });
  return element;
}

function parseInto(parent, html, doc) {
  const tokens = String(html).matchAll(/<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[A-Za-z_:][\w:.-]*(?:\s*=\s*"[^"]*")?)*)\s*\/?>|([^<]+)/g);
  const stack = [parent];
  for (const token of tokens) {
    const current = stack[stack.length - 1];
    if (token[4] != null) { current.textContent += token[4]; continue; }
    if (token[1]) { if (stack.length > 1) stack.pop(); continue; }
    if (!token[2]) continue;
    const node = makeElement(token[2], token[3] || "", doc);
    current.appendChild(node);
    if (node.localName === "button" || node.localName === "a" || node.localName === "option" || node.localName === "span" || node.localName === "h1" || node.localName === "h2") {
      node._labelHost = true;
    }
    if (!VOID.has(node.localName) && !token[0].endsWith("/>")) stack.push(node);
  }
  const fill = (node) => {
    for (const child of node.children) fill(child);
    if (node._labelHost && !node.textContent) node.textContent = node.children.map((child) => child.textContent).join("") || node.textContent;
    if (node._labelHost) {
      const own = (node._html || "").replace(/<[^>]+>/g, "");
      if (own.trim()) node.textContent = own.trim();
    }
  };
  fill(parent);
}

function createDocument() {
  const doc = {
    activeElement: null, elements: [], byId: new Map(), listeners: {},
    documentElement: { dataset: { composition: "instrument" } }, title: "",
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) { if (this.listeners[type]) this.listeners[type] = this.listeners[type].filter((item) => item !== fn); },
    createElement(tag) { return makeElement(tag, "", doc); },
    getElementById(id) { return doc.byId.get(id) || doc.elements.find((el) => el.id === id) || null; },
    add(el) {
      if (!doc.elements.includes(el)) doc.elements.push(el);
      if (el.id) doc.byId.set(el.id, el);
      for (const child of el.children) doc.add(child);
    },
    remove(el) {
      const drop = (node) => {
        node.isConnected = false;
        doc.elements = doc.elements.filter((item) => item !== node);
        if (node.id && doc.byId.get(node.id) === node) doc.byId.delete(node.id);
        for (const child of node.children) drop(child);
      };
      drop(el);
    },
    querySelector(selector) { return doc.body.querySelector(selector) || (matches(doc.body, selector) ? doc.body : null); },
    querySelectorAll(selector) { return [...(matches(doc.body, selector) ? [doc.body] : []), ...doc.body.querySelectorAll(selector)]; },
  };
  const body = makeElement("body", "", doc);
  body.isConnected = true;
  doc.body = body;
  const view = makeElement("main", 'id="view"', doc);
  body.appendChild(view);
  doc.view = view;
  doc.activeElement = body;
  return doc;
}

const NativeFormData = globalThis.FormData;
globalThis.FormData = class {
  constructor(form) {
    this.pairs = [];
    if (!form) return;
    if (form instanceof NativeFormData) return;
    const fields = form.querySelectorAll ? form.querySelectorAll("input, select, textarea") : [];
    for (const field of fields) {
      const name = field.getAttribute("name");
      if (name) this.pairs.push([name, field.value]);
    }
  }
  [Symbol.iterator]() { return this.pairs[Symbol.iterator](); }
};

const bootDoc = createDocument();
globalThis.document = bootDoc;
globalThis.location = { origin: "http://verdict.test", href: "http://verdict.test/app.html", hash: "#/loans/new", replace() {} };
globalThis.window = { addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: true }), scrollTo() {} };
globalThis.matchMedia = () => ({ matches: true });
globalThis.requestAnimationFrame = (fn) => { fn?.(); return 1; };
globalThis.CSS = { escape: (value) => value };

const core = await import("../../frontend/shared/ws/core.js");
const { api } = core;
const { viewNewLoan } = await import("../../frontend/shared/ws/screens/newloan.js");
const { viewPortfolio } = await import("../../frontend/shared/ws/screens/portfolio.js");
const { viewOverview } = await import("../../frontend/shared/ws/screens/overview.js");

function stubApi(overrides) {
  const original = {};
  for (const key of Object.keys(overrides)) {
    original[key] = api[key];
    api[key] = overrides[key];
  }
  return () => { for (const key of Object.keys(original)) api[key] = original[key]; };
}

function useDoc() {
  const doc = createDocument();
  globalThis.document = doc;
  return doc;
}

function firstSubmit(form) {
  return form.querySelectorAll("button").find((button) => (button.getAttribute("type") || "submit") === "submit");
}

async function enterSubmit(doc) {
  const form = doc.querySelector("[data-loan-form]");
  const submitter = firstSubmit(form);
  assert.ok(form && submitter, "form and a submit button exist");
  await form.fire("submit", { submitter });
}

const loanCase = (id, extra = {}) => ({
  loan_id: id, external_ref: `SYN-${id}`, readiness: "COLLECTING", version: 1, closing_date: "2027-01-15",
  blocking_finding_count: 0, open_task_count: 0, pending_proposal_count: 0, ...extra,
});

async function waitFor(check) {
  for (let i = 0; i < 20; i += 1) {
    if (check()) return;
    await new Promise((done) => setImmediate(done));
  }
  assert.fail("timed out");
}

test("Enter saves the Loan Estimate; Save terms only acts only when that button is used", async () => {
  const doc = useDoc();
  core.store.me = { principal_id: "u1", role: "closer", actions: ["loan.create", "loan.edit_draft"] };
  core.setRoute("newloan");
  const bodies = [];
  let release;
  let pending;
  const restore = stubApi({
    createLoan: async (body) => {
      bodies.push(body);
      if (bodies.length === 1) await new Promise((done) => { release = done; });
      return { loan_id: "loan-new", external_ref: body.external_ref, version: 1 };
    },
  });
  try {
    await viewNewLoan();
    pending = enterSubmit(doc);
    await waitFor(() => bodies.length === 1);
    assert.ok(bodies[0].loan_estimate, "Enter keeps the Loan Estimate");
    const used = doc.querySelector("[data-create]");
    assert.equal(used.textContent, "Saving…");
    await enterSubmit(doc);
    assert.equal(bodies.length, 1, "a second save is refused while the first is under way");
    release();
    await pending;
    pending = null;

    await viewNewLoan();
    await doc.querySelector("[data-save-draft]").fire("click");
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1].loan_estimate, undefined);

    const loan = { loan_id: "loan-existing", version: 1, external_ref: "SYN-EXIST-1", workflow: { next_action: "ENTER_LOAN_ESTIMATE", actionable_by_me: true } };
    let saved = null;
    restore();
    const restoreExisting = stubApi({
      loan: async () => loan,
      saveLoanEstimate: async (_id, body) => { saved = body; return { loan_id: loan.loan_id, version: 2 }; },
    });
    try {
      await viewNewLoan(loan.loan_id);
      await enterSubmit(doc);
      assert.ok(saved?.loan_estimate, "Enter on an existing case saves the Loan Estimate");
    } finally { restoreExisting(); }
  } finally {
    release?.();
    if (pending) await pending.catch(() => {});
    restore();
  }
});

test("a save that finishes after leaving still names the case and version", async () => {
  const doc = useDoc();
  core.store.me = { principal_id: "u1", role: "closer", actions: ["loan.create", "loan.edit_draft"] };
  core.setRoute("newloan");
  globalThis.location.hash = "#/loans/new";
  let release;
  let pending;
  const restore = stubApi({
    createLoan: () => new Promise((done) => { release = done; }),
  });
  try {
    await viewNewLoan();
    pending = enterSubmit(doc);
    await waitFor(() => Boolean(release));
    core.paint("<div>Another screen</div>");
    const hash = location.hash;
    release({ loan_id: "loan-left", external_ref: "SYN-LEFT-1", version: 3 });
    await pending;
    pending = null;
    const toast = doc.getElementById("ws-toast");
    assert.ok(toast, "toast is shown");
    assert.match(toast.textContent, /created at version 3/);
    assert.equal(location.hash, hash);
    assert.equal(doc.querySelector(".sheet-backdrop"), null);
    assert.equal(doc.querySelectorAll("#ws-toast").length, 1);
  } finally {
    release?.({ loan_id: "loan-left", external_ref: "SYN-LEFT-1", version: 3 });
    if (pending) await pending.catch(() => {});
    restore();
  }
});

test("Load more cases keeps search text and choices that were not applied", async () => {
  const doc = useDoc();
  core.store.me = { principal_id: "u1", role: "closer", actions: ["loan.create", "loan.read"] };
  core.setRoute("loans");
  const calls = [];
  const restore = stubApi({
    portfolio: async (params) => {
      calls.push({ ...params });
      if (params.cursor) return { items: [loanCase("b")], next_cursor: null };
      return { items: [loanCase("a")], next_cursor: "more" };
    },
  });
  try {
    await viewPortfolio();
    doc.querySelector('[name="q"]').value = "typed but not applied";
    doc.querySelector('[name="readiness"]').value = "HELD";
    doc.querySelector('[name="action"]').value = "blockers";
    doc.querySelector('[name="sort"]').value = "date";
    await doc.querySelector("[data-more]").fire("click");
    assert.equal(doc.querySelector('[name="q"]').value, "typed but not applied");
    assert.equal(doc.querySelector('[name="readiness"]').value, "HELD");
    assert.equal(doc.querySelector('[name="action"]').value, "blockers");
    assert.equal(doc.querySelector('[name="sort"]').value, "date");
    assert.equal(calls[1].q, undefined);
    assert.equal(calls[1].readiness, undefined);
    assert.equal(calls[1].cursor, "more");
  } finally { restore(); }
});

test("after the last page, focus lands on a case or control that is still on the page", async () => {
  const doc = useDoc();
  core.store.me = { principal_id: "u1", role: "closer", actions: ["loan.create", "loan.read"] };
  core.setRoute("loans");
  let page = 0;
  const restore = stubApi({
    portfolio: async (params) => {
      page += 1;
      if (params.cursor) return { items: [loanCase("hidden", { blocking_finding_count: 0 })], next_cursor: null };
      return { items: [loanCase("shown", { blocking_finding_count: 2 })], next_cursor: "more" };
    },
  });
  try {
    await viewPortfolio();
    doc.querySelector('[name="action"]').value = "blockers";
    doc.querySelector("[data-filters]").onsubmit({ preventDefault() {} });
    await waitFor(() => doc.querySelector("#portfolio-results a"));
    const more = doc.querySelector("[data-more]");
    more.focus();
    await more.fire("click");
    assert.equal(doc.querySelector('#portfolio-results a[href="#/loans/hidden/examine"]'), null);
    assert.equal(doc.activeElement?.getAttribute("href"), "#/loans/shown/examine");

    page = 0;
    restore();
    const restoreEmpty = stubApi({
      portfolio: async (params) => {
        if (params.cursor) return { items: [], next_cursor: null };
        return { items: [loanCase("only")], next_cursor: "more" };
      },
    });
    try {
      core.setRoute("loans");
      await viewPortfolio();
      if (doc.querySelector("[data-clear]")) {
        await doc.querySelector("[data-clear]").fire("click");
        await waitFor(() => doc.querySelector("[data-more]"));
      }
      const again = doc.querySelector("[data-more]");
      again.focus();
      await again.fire("click");
      assert.ok(doc.querySelector("#portfolio-results")?.contains(doc.activeElement), "focus stays in the results");
      assert.notEqual(doc.activeElement, doc.body);
    } finally { restoreEmpty(); }
  } finally { restore(); }
});

test("admin setup counts one missing role as one role to add", async () => {
  const doc = useDoc();
  core.store.me = { principal_id: "usr-me", role: "org_admin", display_name: "A", actions: ["organization.manage"] };
  core.setRoute("overview");
  const admin = { principal_id: "usr-me", display_name: "A", role: "org_admin", active: true };
  const restore = stubApi({
    members: async () => ({ items: [admin, { principal_id: "usr-c", display_name: "C", role: "closer", active: true }] }),
  });
  try {
    await viewOverview();
    assert.match(doc.view.innerHTML, /Setup · 1 role to add/);
    assert.doesNotMatch(doc.view.innerHTML, /2 roles to add/);
    restore();
    const restoreApprover = stubApi({
      members: async () => ({ items: [admin, { principal_id: "usr-a", display_name: "P", role: "approver", active: true }] }),
    });
    try {
      await viewOverview();
      assert.match(doc.view.innerHTML, /Setup · 1 role to add/);
    } finally { restoreApprover(); }
  } finally { restore(); }
});
