// Faults on the investigation screen: stacked dialogs, the empty-correction notice, and a failed live refresh.
//
// Run: node --test tests/js/investigation_faults.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

function createFakeDom() {
  const docListeners = new Map();
  const winListeners = new Map();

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

  const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

  class FakeElement {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.localName = tag.toLowerCase();
      this.id = "";
      this.className = "";
      this.textContent = "";
      this._html = "";
      this.parentNode = null;
      this.children = [];
      this.attrs = new Map();
      this.dataset = {};
      this._listeners = new Map();
      this.hidden = false;
      this.open = false;
      this.value = "";
      this.scrollTop = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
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
        toggle: (name, force) => {
          const on = force ?? !this.classList.contains(name);
          if (on) this.classList.add(name); else this.classList.remove(name);
          return on;
        },
      };
    }

    get isConnected() {
      let node = this;
      while (node) {
        if (node === doc.body || node === doc.documentElement) return true;
        node = node.parentNode;
      }
      return false;
    }

    get innerHTML() { return this._html; }
    set innerHTML(html) {
      this._html = String(html);
      this.children = [];
      this.ingest(this._html);
    }

    ingest(html) {
      const source = String(html);
      const openTag = /<([a-zA-Z][\w-]*)([^>]*)>/g;
      let cursor = 0;
      while (cursor < source.length) {
        openTag.lastIndex = cursor;
        const match = openTag.exec(source);
        if (!match) break;
        const tag = match[1];
        const child = new FakeElement(tag);
        const raw = match[2] || "";
        for (const attr of raw.matchAll(/([A-Za-z_:][\w:.-]*)(?:="([^"]*)")?/g)) {
          child.setAttribute(attr[1], attr[2] ?? "");
          if (attr[1] === "class") child.className = attr[2] ?? "";
        }
        if (VOID.has(tag.toLowerCase()) || /\/\s*$/.test(raw)) {
          this.appendChild(child);
          cursor = match.index + match[0].length;
          continue;
        }
        const innerStart = match.index + match[0].length;
        let depth = 1;
        let scan = innerStart;
        let closeAt = -1;
        while (scan < source.length && depth > 0) {
          const openHere = new RegExp(`<${tag}(?=[\\s>/])`, "g");
          openHere.lastIndex = scan;
          const opened = openHere.exec(source);
          const nextOpen = opened ? opened.index : -1;
          const nextClose = source.indexOf(`</${tag}>`, scan);
          if (nextClose < 0) break;
          if (nextOpen >= 0 && nextOpen < nextClose) {
            depth += 1;
            scan = nextOpen + 1;
          } else {
            depth -= 1;
            if (depth === 0) closeAt = nextClose;
            scan = nextClose + 1;
          }
        }
        const inner = closeAt >= 0 ? source.slice(innerStart, closeAt) : source.slice(innerStart);
        child._html = inner;
        child.textContent = inner.replace(/<[^>]+>/g, "");
        this.appendChild(child);
        if (/<[a-zA-Z]/.test(inner)) child.ingest(inner);
        cursor = closeAt >= 0 ? closeAt + tag.length + 3 : source.length;
      }
    }

    setAttribute(name, value) {
      const str = String(value);
      this.attrs.set(name, str);
      if (name === "id") this.id = str;
      if (name === "class") this.className = str;
      if (name === "hidden") this.hidden = true;
      if (name === "open") this.open = true;
      if (name.startsWith("data-")) {
        this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = str;
      }
    }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    removeAttribute(name) { this.attrs.delete(name); }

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
    contains(node) {
      let current = node;
      while (current) {
        if (current === this) return true;
        current = current.parentNode;
      }
      return false;
    }

    addEventListener(type, fn) { addListener(this._listeners, type, fn); }
    removeEventListener(type, fn) { removeListener(this._listeners, type, fn); }
    dispatchEvent(event) {
      event.target = event.target || this;
      event.currentTarget = this;
      const pending = [];
      for (const fn of [...(this._listeners.get(event.type) || [])]) pending.push(fn(event));
      return Promise.all(pending);
    }
    click() { return this.dispatchEvent({ type: "click", target: this, detail: 1 }); }

    matches(selector) {
      return selector.split(",").some((part) => this.matchesOne(part.trim()));
    }
    matchesOne(selector) {
      if (!selector) return false;
      if (selector === ":scope") return true;
      const attr = /^\[([\w:.-]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (attr) return this.attrs.has(attr[1]) && (attr[2] === undefined || this.attrs.get(attr[1]) === attr[2]);
      if (selector.startsWith("#")) return this.id === selector.slice(1);
      if (selector.startsWith(".")) return this.classList.contains(selector.slice(1));
      const tagAttr = /^([a-zA-Z][\w-]*)\[([\w:.-]+)(?:="([^"]*)")?\]$/.exec(selector);
      if (tagAttr) return this.localName === tagAttr[1].toLowerCase() && this.attrs.has(tagAttr[2]) && (tagAttr[3] === undefined || this.attrs.get(tagAttr[2]) === tagAttr[3]);
      if (/^[a-z]+$/i.test(selector)) return this.tagName === selector.toUpperCase();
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
      return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
      const groups = selector.split(",").map((part) => part.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (groups.some((group) => child.matchesPath(group, node))) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }
    matchesPath(selector, root) {
      const parts = selector.split(/\s+/);
      if (parts.length === 1) return this.matchesOne(parts[0]);
      if (!this.matchesOne(parts[parts.length - 1])) return false;
      let node = this.parentNode;
      for (let i = parts.length - 2; i >= 0; i -= 1) {
        const part = parts[i];
        if (part === ">") {
          if (!node || (parts[i - 1] && !node.matchesOne(parts[i - 1]))) return false;
          i -= 1;
          node = node?.parentNode;
          continue;
        }
        while (node && node !== root.parentNode) {
          if (node.matchesOne(part)) break;
          node = node.parentNode;
        }
        if (!node || node === root.parentNode || !node.matchesOne(part)) return false;
        node = node.parentNode;
      }
      return true;
    }

    focus() { if (this.isConnected) doc.activeElement = this; }
    scrollIntoView() {}
    replaceWith(node) {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const at = parent.children.indexOf(this);
      node.parentNode = parent;
      parent.children[at] = node;
      this.parentNode = null;
    }
  }

  const body = new FakeElement("body");
  const view = new FakeElement("main");
  view.id = "view";
  view.setAttribute("id", "view");
  body.appendChild(view);

  const doc = {
    body,
    documentElement: { dataset: {}, style: {} },
    activeElement: body,
    visibilityState: "visible",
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
    querySelector: (selector) => body.querySelector(selector) || (view.matches(selector) ? view : null),
    querySelectorAll: (selector) => {
      const found = body.querySelectorAll(selector);
      if (view.matches(selector)) found.unshift(view);
      return found;
    },
    addEventListener: (type, fn) => addListener(docListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(docListeners, type, fn),
    fire: (type, event = {}) => fire(docListeners, type, event),
  };

  const win = {
    addEventListener: (type, fn) => addListener(winListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(winListeners, type, fn),
    scrollTo() {},
    matchMedia: () => ({ matches: false }),
  };

  return { doc, win, body, view };
}

const loan = {
  loan_id: "loan-1", external_ref: "SYN-1", version: 3, readiness: "HELD",
  latest_evaluation_id: "e1", event_cursor: 7, product_type: "purchase",
  snapshot: { cure_credit_minor: 0, disclosures: { cd: { fees: [{ fee_key: "title_exam", label: "Title exam", amount_minor: 10000 }] } } },
  workflow: {
    next_action: "PROPOSE_CORRECTION", next_action_for_role: "PROPOSE_CORRECTION",
    actionable_by_me: true, available_operations: ["PROPOSE_CORRECTION", "REQUEST_EVIDENCE"],
    allowed_actions: ["PROPOSE_CORRECTION", "REQUEST_EVIDENCE"],
  },
};
const finding = { finding_id: "f1", rule_id: "TRID_CURE", status: "FAIL", blocking: true, amount_minor: 61500, intermediates: { shortfall_minor: 61500, required_cure_minor: 61500 } };
const evaluation = {
  evaluation_id: "e1", loan_version: 3, is_current: true, findings: [finding],
  amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 61500 },
};

const state = {
  loan,
  evaluation,
  preview: { expected_version: 3, evaluation_id: "e1", suggested_ops: [{ op: "set_cure_credit", amount_minor: 61500 }], policy_preview: { changes: [{ path: "cure_credit_minor", before: 0, after: 61500 }] } },
  previewHold: null,
  failReads: false,
  reads: 0,
};

function json(status, body) {
  return { ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body };
}

const dom = createFakeDom();
globalThis.document = dom.doc;
globalThis.window = Object.assign(dom.win, globalThis);
globalThis.location = { origin: "http://verdict.test", hash: "#/loans/loan-1/examine" };
globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
globalThis.CSS = { escape: (value) => String(value) };
globalThis.MutationObserver = class { observe() {} disconnect() {} };
globalThis.sessionStorage = { store: new Map(), getItem(key) { return this.store.get(key) ?? null; }, setItem(key, value) { this.store.set(key, String(value)); }, removeItem(key) { this.store.delete(key); } };
globalThis.EventSource = class { constructor() { this.readyState = 1; } addEventListener() {} close() {} };
globalThis.matchMedia = () => ({ matches: false });
globalThis.fetch = async (url) => {
  const path = new URL(url, location.origin).pathname;
  if (state.failReads) {
    state.reads += 1;
    return json(503, { message: "unavailable" });
  }
  if (path === "/v1/loans/loan-1") { state.reads += 1; return json(200, state.loan); }
  if (path === "/v1/evaluations/e1") return json(200, state.evaluation);
  if (path === "/v1/loans/loan-1/correction-preview") {
    if (state.previewHold) await state.previewHold;
    return json(200, state.preview);
  }
  if (path.endsWith("/audit")) return json(200, { items: [], actor_names: {}, next_cursor: null });
  if (path.endsWith("/tasks") || path.endsWith("/proposals") || path.endsWith("/artifacts")) return json(200, { items: [] });
  return json(200, { items: [] });
};

const { viewInvestigation, leaveInvestigation } = await import("../../frontend/shared/ws/screens/investigation.js");
test.afterEach(() => { leaveInvestigation(); });

function resetCase() {
  leaveInvestigation();
  for (const child of [...dom.body.children]) if (child !== dom.view) child.remove();
  dom.view.innerHTML = "";
  state.loan = { ...loan, workflow: { ...loan.workflow } };
  state.evaluation = { ...evaluation, amounts: { ...evaluation.amounts }, findings: [finding] };
  state.preview = { expected_version: 3, evaluation_id: "e1", suggested_ops: [{ op: "set_cure_credit", amount_minor: 61500 }], policy_preview: { changes: [{ path: "cure_credit_minor", before: 0, after: 61500 }] } };
  state.previewHold = null;
  state.failReads = false;
  state.reads = 0;
  location.hash = "#/loans/loan-1/examine";
}

async function openCase() {
  resetCase();
  await viewInvestigation("loan-1", "examine", "f1");
}

function backdrops() {
  return dom.body.children.filter((child) => child.className === "sheet-backdrop");
}
function action(name) {
  return dom.doc.querySelector(`[data-action="${name}"]`);
}

test("prepare and request do not stack a second dialog", async () => {
  await openCase();
  const prepare = action("prepare");
  const request = action("request");
  assert.ok(prepare, "Prepare correction is on the page");
  assert.ok(request, "Request evidence is on the page");

  let release;
  state.previewHold = new Promise((resolve) => { release = resolve; });
  const first = prepare.click();
  const second = prepare.click();
  release();
  await Promise.all([first, second]);
  assert.equal(backdrops().length, 1, "two Prepare correction presses must open one dialog");

  await backdrops()[0].querySelector("[data-close]").click();
  await request.click();
  await request.click();
  assert.equal(backdrops().length, 1, "two Request evidence presses must open one dialog");
});

test("prepareCorrection stops if a dialog opened while the preview was in flight", async () => {
  await openCase();
  let release;
  state.previewHold = new Promise((resolve) => { release = resolve; });
  const pending = action("prepare").click();
  await action("request").click();
  assert.equal(backdrops().length, 1);
  release();
  await pending;
  assert.equal(backdrops().length, 1, "the late preview must not open a second dialog");
  assert.doesNotMatch(dom.view.innerHTML + (dom.doc.getElementById("action-status")?.innerHTML || ""), /No fee correction is available/);
});

test("the empty correction notice names the cure credit only when it covers a required cure", async () => {
  await openCase();
  state.preview = { expected_version: 3, suggested_ops: [], ops: [], policy_preview: { changes: [] } };

  state.evaluation = { ...evaluation, amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 0 } };
  await viewInvestigation("loan-1", "examine", "f1");
  await action("prepare").click();
  let notice = dom.doc.getElementById("action-status")?.innerHTML || "";
  assert.match(notice, /No fee correction is available/);
  assert.match(notice, /The recorded cure credit already covers the required cure/);

  resetCase();
  state.preview = { expected_version: 3, suggested_ops: [], ops: [], policy_preview: { changes: [] } };
  state.evaluation = { ...evaluation, amounts: { trid_cure_minor: 61500, trid_cure_shortfall_minor: 100 } };
  await viewInvestigation("loan-1", "examine", "f1");
  await action("prepare").click();
  notice = dom.doc.getElementById("action-status")?.innerHTML || "";
  assert.match(notice, /No fee correction is available/);
  assert.doesNotMatch(notice, /The recorded cure credit already covers the required cure/);

  resetCase();
  state.preview = { expected_version: 3, suggested_ops: [], ops: [], policy_preview: { changes: [] } };
  state.evaluation = { ...evaluation, amounts: { trid_cure_minor: 0, trid_cure_shortfall_minor: 0 } };
  await viewInvestigation("loan-1", "examine", "f1");
  await action("prepare").click();
  notice = dom.doc.getElementById("action-status")?.innerHTML || "";
  assert.match(notice, /No fee correction is available/);
  assert.doesNotMatch(notice, /The recorded cure credit already covers the required cure/);
});

async function advance(t, ms) {
  t.mock.timers.tick(ms);
  for (let i = 0; i < 30; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("a failed case refresh shows the note and retries after 30 seconds", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await openCase();
    state.failReads = true;
    const before = state.reads;
    dom.doc.visibilityState = "visible";
    dom.doc.fire("visibilitychange");
    await advance(t, 0);
    await advance(t, 500);
    await advance(t, 1000);
    await advance(t, 2000);
    const chip = dom.doc.querySelector("[data-live]");
    assert.ok(chip, "live chip is on the page");
    assert.equal(chip.querySelector("small").textContent, "Case refresh failed; retrying");
    assert.equal(chip.getAttribute("title"), "Case refresh failed; retrying");
    const afterFail = state.reads;
    assert.ok(afterFail > before, "the failed refresh attempted the case reads");

    await advance(t, 30000);
    assert.ok(state.reads > afterFail, "another refresh is queued 30 seconds after the last failure");

    leaveInvestigation();
    const afterLeave = state.reads;
    await advance(t, 30000);
    assert.equal(state.reads, afterLeave, "leaving the case stops the retry");
  } finally {
    leaveInvestigation();
    t.mock.timers.reset();
  }
});
