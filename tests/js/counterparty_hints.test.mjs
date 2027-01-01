// Regression: counterparty.js labels *_minor inputs as (USD) with placeholder 0.00 and converts
// submitted dollars to cents (* 100), so it must not show the API schema's raw "in cents" hint.

import assert from "node:assert/strict";
import test from "node:test";

class Node {}
class TextNode extends Node {
  constructor(text) { super(); this.nodeType = 3; this.parent = null; this._text = String(text); }
  get textContent() { return this._text; }
  set textContent(v) { this._text = String(v); }
  get isConnected() { return !!this.parent?.isConnected; }
  remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null; } }
}
class Element extends Node {
  constructor(tag) {
    super();
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.attributes = {};
    this._listeners = {};
    this.className = "";
    this.dataset = {};
    this.style = {};
    this.value = "";
    this.disabled = false;
  }
  setAttribute(k, v) { this.attributes[k] = String(v); if (k === "id") this.id = String(v); if (k === "value") this.value = String(v); }
  getAttribute(k) { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
  removeAttribute(k) { delete this.attributes[k]; }
  addEventListener(k, fn) { (this._listeners[k] ||= []).push(fn); }
  dispatchEvent(ev) { for (const fn of this._listeners[ev.type] || []) fn(ev); }
  append(...nodes) {
    for (const n of nodes.flat(Infinity)) {
      if (n === null || n === undefined || n === false) continue;
      if (n instanceof Node) { n.remove(); n.parent = this; this.children.push(n); }
      else this.append(new TextNode(n));
    }
  }
  get firstChild() { return this.children[0] || null; }
  get textContent() { return this.children.map((c) => c.textContent).join(""); }
  set textContent(v) { this.children = []; if (v !== "" && v !== null && v !== undefined) this.append(new TextNode(v)); }
  remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null; } }
  querySelector(selector) {
    const match = (el) => {
      if (selector.startsWith("#")) return el.id === selector.slice(1) || el.getAttribute("id") === selector.slice(1);
      if (selector.startsWith(".")) return String(el.className).split(/\s+/).includes(selector.slice(1));
      return el.tagName === selector.toUpperCase();
    };
    for (const c of this.children) {
      if (!(c instanceof Element)) continue;
      if (match(c)) return c;
      const found = c.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
}

globalThis.Node = Node;
globalThis.Element = Element;
globalThis.HTMLElement = Element;
globalThis.document = {
  createElement: (tag) => new Element(tag),
  createTextNode: (text) => new TextNode(text),
  getElementById: () => null,
  querySelector: () => null,
};
globalThis.location = { hash: "#/counterparty/task-1" };
globalThis.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };

const { render } = await import("../../frontend/workspace/js/views/counterparty.js");

const TASK_KINDS = {
  INSURANCE_BINDER: {
    kind: "INSURANCE_BINDER",
    fields: {
      binder_status: { type: "string", required: true, enum: ["BOUND", "EXCEPTION", "PENDING", "CANCELLED"], description: "Binder state reported by the insurer." },
      coverage_amount_minor: { type: "integer", required: false, required_when: { binder_status: "BOUND" }, description: "Dwelling coverage in cents. Must be sent when the binder is bound; not needed otherwise." },
      annual_premium_minor: { type: "integer", required: false, description: "Annual premium in cents." },
      effective_date: { type: "string", required: false, required_when: { binder_status: "BOUND" }, description: "Policy effective date, YYYY-MM-DD. Must be sent when the binder is bound; not needed otherwise." },
      open_exception: { type: "string|null", required: false, description: "Open underwriting exception code, or null if none." },
    },
  },
  TITLE_FEE_REVISION: {
    kind: "TITLE_FEE_REVISION",
    fields: {
      fee_key: { type: "string", required: true, description: "Fee key exactly as it appears on the current closing disclosure." },
      amount_minor: { type: "integer", required: true, description: "Revised fee amount in cents." },
      reason: { type: "string", required: false, description: "Why the fee changed (invoice correction, etc.)." },
    },
  },
};

async function renderDetail(kind, permittedFields) {
  const outlet = document.createElement("main");
  const cleanups = [];
  const submitted = [];
  const api = {
    assignedTasks: async () => ({
      items: [{
        task_id: "task-1",
        kind,
        state: "INVITED",
        loan_ref: "SYN-TEST-0001",
        expires_at: "2099-01-01T00:00:00Z",
        instructions: "Confirm the requested details.",
        permitted_fields: permittedFields,
        submissions: [],
      }],
    }),
    taskKind: async (k) => TASK_KINDS[k],
    submit: async (_id, fields) => {
      submitted.push(fields);
      return { submission_id: "sub-1", state: "VALIDATED" };
    },
  };
  await render({
    api,
    me: { peer: true, role: kind === "INSURANCE_BINDER" ? "insurance_peer" : "title_peer", organization_id: "org-peer" },
    outlet,
    params: ["task-1"],
    onCleanup: (fn) => cleanups.push(fn),
    go() {},
  });
  return {
    outlet,
    submitted,
    hintFor: (fieldId) => {
      const input = outlet.querySelector(`#${fieldId}`);
      assert.ok(input, `missing input #${fieldId}`);
      const hintId = input.getAttribute("aria-describedby");
      return outlet.querySelector(`#${hintId}`)?.textContent ?? "";
    },
    cleanup: () => cleanups.forEach((fn) => fn()),
  };
}

test("insurance binder money field hints say dollars to match USD input conversion", async () => {
  const view = await renderDetail("INSURANCE_BINDER", [
    "binder_status", "coverage_amount_minor", "annual_premium_minor", "effective_date", "open_exception",
  ]);
  try {
    const coverageHint = view.hintFor("f-coverage_amount_minor");
    const premiumHint = view.hintFor("f-annual_premium_minor");
    assert.doesNotMatch(coverageHint, /\bin cents\b/i);
    assert.match(coverageHint, /Dwelling coverage in dollars\. Must be sent when the binder is bound; not needed otherwise\./);
    assert.doesNotMatch(premiumHint, /\bin cents\b/i);
    assert.match(premiumHint, /Annual premium in dollars\./);
    assert.equal(view.hintFor("f-binder_status"), "Binder state reported by the insurer.");

    view.outlet.querySelector("#f-binder_status").value = "BOUND";
    view.outlet.querySelector("#f-coverage_amount_minor").value = "420000.00";
    view.outlet.querySelector("#f-annual_premium_minor").value = "4380.50";
    view.outlet.querySelector("#f-effective_date").value = "2026-12-10";
    view.outlet.querySelector("form").dispatchEvent({ type: "submit", preventDefault() {} });
    await Promise.resolve();
    assert.deepEqual(view.submitted[0], {
      binder_status: "BOUND",
      coverage_amount_minor: 42000000,
      annual_premium_minor: 438050,
      effective_date: "2026-12-10",
      open_exception: null,
    });
  } finally {
    view.cleanup();
  }
});

test("title fee revision money field hint says dollars to match USD input conversion", async () => {
  const view = await renderDetail("TITLE_FEE_REVISION", ["fee_key", "amount_minor", "reason"]);
  try {
    const amountHint = view.hintFor("f-amount_minor");
    assert.doesNotMatch(amountHint, /\bin cents\b/i);
    assert.match(amountHint, /Revised fee amount in dollars\./);
    assert.equal(view.hintFor("f-fee_key"), "Fee key exactly as it appears on the current closing disclosure.");

    view.outlet.querySelector("#f-fee_key").value = "title_settlement_fee";
    view.outlet.querySelector("#f-amount_minor").value = "800.00";
    view.outlet.querySelector("form").dispatchEvent({ type: "submit", preventDefault() {} });
    await Promise.resolve();
    assert.deepEqual(view.submitted[0], {
      fee_key: "title_settlement_fee",
      amount_minor: 80000,
    });
  } finally {
    view.cleanup();
  }
});
