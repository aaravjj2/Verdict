// Regression tests for the five faults in TASKS/workspace.md.
//
// Run: node --test tests/js/workspace_faults.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

function createFakeDom() {
  const docListeners = new Map();
  const winListeners = new Map();
  const rafQueue = [];

  function addListener(map, type, fn) {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type).add(fn);
  }
  function removeListener(map, type, fn) {
    map.get(type)?.delete(fn);
  }
  function fire(map, type, event) {
    for (const fn of [...(map.get(type) || [])]) fn(event);
  }

  class FakeElement {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this._html = "";
      this.parentNode = null;
      this.children = [];
      this.attrs = new Map();
      this._disabled = false;
      this._listeners = new Map();
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach((n) => set.add(n));
          this.className = [...set].join(" ");
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          names.forEach((n) => set.delete(n));
          this.className = [...set].join(" ");
        },
        contains: (name) => this.className.split(/\s+/).includes(name),
      };
    }

    get isConnected() {
      let node = this;
      while (node) {
        if (node === doc.body) return true;
        node = node.parentNode;
      }
      return false;
    }

    get disabled() {
      return this._disabled;
    }
    set disabled(val) {
      this._disabled = Boolean(val);
      // Mirror browsers: disabling the focused button drops focus behind the dialog.
      if (this._disabled && doc.activeElement === this) {
        doc.activeElement = doc.body;
      }
    }

    get innerHTML() {
      return this._html;
    }
    set innerHTML(html) {
      this._html = String(html);
      if (this.className === "sheet-backdrop") {
        this.children = [];
        const dialog = new FakeElement("div");
        dialog.className = "sheet";
        dialog.setAttribute("role", "dialog");
        const body = new FakeElement("div");
        body.className = "sheet__body";
        const foot = new FakeElement("div");
        foot.className = "sheet__foot";
        const closeBtn = new FakeElement("button");
        closeBtn.className = "btn";
        closeBtn.setAttribute("data-close", "");
        closeBtn.textContent = "Cancel";
        foot.appendChild(closeBtn);
        const confirmBtn = new FakeElement("button");
        confirmBtn.className = "btn btn--primary";
        confirmBtn.setAttribute("data-confirm", "");
        const match = this._html.match(/data-confirm[^>]*>([^<]*)</);
        confirmBtn.textContent = match ? match[1] : "Confirm";
        foot.appendChild(confirmBtn);
        dialog.appendChild(body);
        dialog.appendChild(foot);
        this.appendChild(dialog);
      }
    }

    setAttribute(name, value) {
      const str = String(value);
      this.attrs.set(name, str);
      if (name === "id") this.id = str;
    }
    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }
    removeAttribute(name) {
      this.attrs.delete(name);
    }

    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
    }

    addEventListener(type, fn) {
      addListener(this._listeners, type, fn);
    }
    removeEventListener(type, fn) {
      removeListener(this._listeners, type, fn);
    }
    dispatchEvent(event) {
      event.target = event.target || this;
      fire(this._listeners, event.type, event);
    }

    matches(selector) {
      if (selector === "[data-confirm]") return this.attrs.has("data-confirm");
      if (selector === "[data-close]") return this.attrs.has("data-close");
      if (selector === ".sheet") return this.classList.contains("sheet");
      if (selector === ".sheet__body") return this.classList.contains("sheet__body");
      if (selector === ".sheet__error") return this.classList.contains("sheet__error");
      return false;
    }

    closest(selector) {
      let node = this;
      while (node) {
        if (node.matches?.(selector)) return node;
        node = node.parentNode;
      }
      return null;
    }

    querySelector(selector) {
      for (const child of this.children) {
        if (child.matches(selector)) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }

    querySelectorAll(selector) {
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (selector.split(",").some((part) => child.matches(part.trim()))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    focus() {
      if (!this._disabled && this.isConnected) {
        doc.activeElement = this;
      }
    }
  }

  const body = new FakeElement("body");
  const trigger = new FakeElement("button");
  trigger.focus = () => {
    trigger.focusCalls = (trigger.focusCalls || 0) + 1;
    if (trigger.isConnected) doc.activeElement = trigger;
  };
  body.appendChild(trigger);

  const doc = {
    body,
    activeElement: trigger,
    documentElement: { dataset: {} },
    createElement: (tag) => new FakeElement(tag),
    getElementById: (id) => {
      const walk = (node) => {
        if (node.id === id) return node;
        for (const child of node.children) {
          const found = walk(child);
          if (found) return found;
        }
        return null;
      };
      return walk(body);
    },
    querySelector: (selector) => body.querySelector(selector),
    querySelectorAll: (selector) => body.querySelectorAll(selector),
    addEventListener: (type, fn) => addListener(docListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(docListeners, type, fn),
    pressKey: (key) => {
      const event = { key, prevented: false, preventDefault() { this.prevented = true; } };
      fire(docListeners, "keydown", event);
      return event;
    },
  };

  const win = {
    addEventListener: (type, fn) => addListener(winListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(winListeners, type, fn),
    hashChange: () => fire(winListeners, "hashchange", {}),
    scrollTo: () => {},
  };

  const flushRaf = () => {
    while (rafQueue.length) rafQueue.shift()();
  };

  return {
    doc,
    win,
    body,
    trigger,
    raf: (fn) => rafQueue.push(fn),
    flushRaf,
    click: (wrapper, target) => wrapper.dispatchEvent({ type: "click", target }),
    backdrop: () => body.children.find((c) => c.className === "sheet-backdrop") || null,
  };
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const dom = createFakeDom();
globalThis.document = dom.doc;
globalThis.window = dom.win;
globalThis.location = { origin: "http://verdict.test", hash: "#/loans/a/examine" };
globalThis.requestAnimationFrame = dom.raf;

const { sheet, findingHeadline } = await import("../../frontend/shared/ws/core.js");
const evidenceInspector = await import("../../frontend/shared/ws/evidence-inspector.js");

function resetDom() {
  for (const child of [...dom.body.children]) {
    if (child !== dom.trigger) child.remove();
  }
  dom.trigger.focusCalls = 0;
  dom.doc.activeElement = dom.trigger;
}

test("sheet keeps dialog open on Escape, backdrop click, and Cancel while pending", async () => {
  resetDom();
  const pending = deferred();
  let cancelled = 0;
  sheet({
    title: "Approve",
    body: "<p>Confirm?</p>",
    confirm: "Approve",
    onConfirm: () => pending.promise,
    onCancel: () => { cancelled += 1; },
  });
  dom.flushRaf();
  const wrapper = dom.backdrop();
  const confirmBtn = wrapper.querySelector("[data-confirm]");
  const cancelBtn = wrapper.querySelector("[data-close]");

  dom.click(wrapper, confirmBtn);
  assert.equal(confirmBtn.textContent, "Working…");

  const escEvent = dom.doc.pressKey("Escape");
  assert.equal(escEvent.prevented, true);
  assert.equal(wrapper.isConnected, true, "Escape must not close while pending");

  dom.click(wrapper, wrapper);
  assert.equal(wrapper.isConnected, true, "backdrop click must not close while pending");

  dom.click(wrapper, cancelBtn);
  assert.equal(wrapper.isConnected, true, "Cancel must not close while pending");
  assert.equal(cancelled, 0);

  pending.resolve(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(wrapper.isConnected, false, "dialog closes after resolve");
});

test("sheet allows Back (hashchange) while pending and shows toast if request fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetDom();
  const pending = deferred();
  sheet({
    title: "Approve",
    body: "<p>Confirm?</p>",
    confirm: "Approve",
    onConfirm: () => pending.promise,
  });
  dom.flushRaf();
  const wrapper = dom.backdrop();
  dom.click(wrapper, wrapper.querySelector("[data-confirm]"));

  dom.win.hashChange();
  assert.equal(wrapper.isConnected, false, "Back must still close dialog");

  pending.reject(new Error("Server exploded"));
  await new Promise((r) => setImmediate(r));
  const toastEl = dom.doc.getElementById("ws-toast");
  assert.ok(toastEl, "toast must be shown when failed request settles after Back");
  assert.equal(toastEl.textContent, "Server exploded");
  assert.equal(toastEl.getAttribute("role"), "alert");
  assert.ok(toastEl.classList.contains("toast--bad"));
});

test("sheet uses fallback toast message after Back when error has no message", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  resetDom();
  const pending = deferred();
  sheet({
    title: "Approve",
    body: "<p>Confirm?</p>",
    confirm: "Approve",
    onConfirm: () => pending.promise,
  });
  dom.flushRaf();
  const wrapper = dom.backdrop();
  dom.click(wrapper, wrapper.querySelector("[data-confirm]"));

  dom.win.hashChange();
  pending.reject({});
  await new Promise((r) => setImmediate(r));
  const toastEl = dom.doc.getElementById("ws-toast");
  assert.equal(toastEl?.textContent, "That request did not complete.");
  assert.ok(toastEl?.classList.contains("toast--bad"));
});

test("sheet does not refocus previous trigger when request resolves after Back", async () => {
  resetDom();
  const pending = deferred();
  sheet({
    title: "Approve",
    body: "<p>Confirm?</p>",
    confirm: "Approve",
    onConfirm: () => pending.promise,
  });
  dom.flushRaf();
  const wrapper = dom.backdrop();
  dom.click(wrapper, wrapper.querySelector("[data-confirm]"));

  dom.win.hashChange();
  const callsAfterBack = dom.trigger.focusCalls;
  assert.equal(callsAfterBack, 1);

  pending.resolve(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(dom.trigger.focusCalls, callsAfterBack, "close() after Back must not refocus again");
});

test("sheet keeps focus via aria-disabled and never calls onConfirm twice", async () => {
  resetDom();
  const pending = deferred();
  let calls = 0;
  sheet({
    title: "Approve",
    body: "<p>Confirm?</p>",
    confirm: "Approve",
    onConfirm: () => {
      calls += 1;
      return pending.promise;
    },
  });
  dom.flushRaf();
  const wrapper = dom.backdrop();
  const confirmBtn = wrapper.querySelector("[data-confirm]");
  confirmBtn.focus();

  dom.click(wrapper, confirmBtn);
  assert.equal(confirmBtn.disabled, false, "must not set native disabled");
  assert.equal(confirmBtn.getAttribute("aria-disabled"), "true");
  assert.equal(confirmBtn.getAttribute("aria-busy"), "true");
  assert.equal(dom.doc.activeElement, confirmBtn, "focus must stay on confirm button");

  dom.click(wrapper, confirmBtn);
  assert.equal(calls, 1, "second press must not call onConfirm twice");

  pending.resolve(true);
  await new Promise((r) => setImmediate(r));
});

test("sheet restores label, aria-disabled, and aria-busy after error and after return false", async () => {
  // Error case
  resetDom();
  sheet({
    title: "Approve",
    body: "<p>Confirm?</p>",
    confirm: "Submit now",
    onConfirm: async () => { throw new Error("Nope"); },
  });
  dom.flushRaf();
  const errWrapper = dom.backdrop();
  const errBtn = errWrapper.querySelector("[data-confirm]");
  dom.click(errWrapper, errBtn);
  await new Promise((r) => setImmediate(r));

  assert.equal(errWrapper.isConnected, true);
  assert.equal(errBtn.textContent, "Submit now");
  assert.equal(errBtn.getAttribute("aria-disabled"), null);
  assert.equal(errBtn.getAttribute("aria-busy"), null);
  assert.ok(errWrapper.querySelector(".sheet__error"), "error notice should render inline");

  // return false case (e.g. sign-out)
  resetDom();
  sheet({
    title: "Sign out",
    body: "<p>Leave?</p>",
    confirm: "Sign out",
    onConfirm: async () => false,
  });
  dom.flushRaf();
  const falseWrapper = dom.backdrop();
  const falseBtn = falseWrapper.querySelector("[data-confirm]");
  dom.click(falseWrapper, falseBtn);
  await new Promise((r) => setImmediate(r));

  assert.equal(falseWrapper.isConnected, true);
  assert.equal(falseBtn.textContent, "Sign out");
  assert.equal(falseBtn.getAttribute("aria-disabled"), null);
  assert.equal(falseBtn.getAttribute("aria-busy"), null);
});

test("findingHeadline for TRID_CURE only claims credit covers cure on PASS with known amount", () => {
  const loan = { snapshot: {} };

  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "UNKNOWN", intermediates: {} }, loan),
    "The borrower's credit could not be checked: information is missing",
  );
  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "PASS", intermediates: { required_cure_minor: null }, summary: "Pending review" }, loan),
    "Pending review",
  );
  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "PASS", intermediates: {} }, loan),
    "The cure could not be checked",
  );
  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "FAIL", intermediates: { shortfall_minor: 0, required_cure_minor: 50000 } }, loan),
    "The cure could not be checked",
  );
  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "NOT_APPLICABLE", intermediates: {}, summary: "No cure needed" }, loan),
    "No cure needed",
  );
  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "FAIL", intermediates: { shortfall_minor: 61500, required_cure_minor: 100000 } }, loan),
    "A cure shortfall of $615.00 remains against $1,000.00 required",
  );
  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "PASS", intermediates: { shortfall_minor: 0, required_cure_minor: 100000 } }, loan),
    "The recorded credit covers the $1,000.00 required cure",
  );
  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "PASS", intermediates: { shortfall_minor: 0, required_cure_minor: 0 } }, loan),
    "The recorded credit covers the $0.00 required cure",
  );
  assert.equal(
    findingHeadline({ rule_id: "TRID_CURE", status: "FAIL", intermediates: { shortfall_minor: 61500 }, summary: "Shortfall without total" }, loan),
    "Shortfall without total",
  );
});

test("financialFieldValue masks sensitive fields and formats _minor safe integers as money", () => {
  const { financialFieldValue } = evidenceInspector;
  assert.equal(typeof financialFieldValue, "function", "financialFieldValue must be exported");

  assert.equal(
    financialFieldValue({ source_region: { json_pointer: "/disclosures/cd/fees/0/amount_minor" }, normalized_value: 350000 }),
    "$3,500.00",
  );
  assert.equal(
    financialFieldValue({ source_region: { json_pointer: "/disclosures/cd/cure_credit_minor" }, normalized_value: 0 }),
    "$0.00",
  );
  assert.equal(
    financialFieldValue({ source_region: { json_pointer: "/disclosures/cd/amount_minor" }, normalized_value: 350000, taint: { sensitivity: "restricted" } }),
    "Masked",
  );
  assert.equal(
    financialFieldValue({ source_region: { json_pointer: "/disclosures/cd/amount_minor" }, normalized_value: 350000, taint: { sensitivity: "npi" } }),
    "Masked",
  );
  assert.equal(
    financialFieldValue({ source_region: { json_pointer: "/disclosures/cd/amount_minor" }, normalized_value: "350000" }),
    "350000",
  );
  assert.equal(
    financialFieldValue({ source_region: { json_pointer: "/disclosures/cd/amount_minor" }, normalized_value: null }),
    "—",
  );
  assert.equal(
    financialFieldValue({ source_region: { json_pointer: "/disclosures/cd/disclosed/apr_pct" }, normalized_value: "6.500" }),
    "6.500",
  );
  assert.equal(
    financialFieldValue({ source_region: { json_pointer: "/disclosures/cd/disclosed/note" }, normalized_value: "<b>hi</b>" }),
    "<b>hi</b>",
  );
});

test("a sheet showing a one-time code closes only by its buttons", () => {
  resetDom();
  let cancelled = 0;
  sheet({ title: "Code", body: "<p>invite_x</p>", keep: true, onCancel: () => { cancelled += 1; } });
  dom.flushRaf();
  const wrapper = dom.backdrop();
  dom.doc.pressKey("Escape");
  dom.click(wrapper, wrapper);
  assert.equal(wrapper.isConnected, true);
  assert.equal(cancelled, 0);
  dom.click(wrapper, wrapper.querySelector("[data-close]"));
  assert.equal(wrapper.isConnected, false);
  assert.equal(cancelled, 1);
});
