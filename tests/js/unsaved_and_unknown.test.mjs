// Unsaved Verify drafts, unknown correction figures, and related record faults.
//
// Run: node --test tests/js/unsaved_and_unknown.test.mjs

import assert from "node:assert/strict";
import test from "node:test";

function createFakeDom() {
  const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
  const unescape = (value) => String(value ?? "").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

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
      this.disabled = false;
      this.value = "";
      this.files = [];
      this.scrollLeft = 0;
      this.clientWidth = 0;
      this.offsetWidth = 0;
      this.tabIndex = 0;
      this.isConnected = true;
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
        if (tag.toLowerCase() === "textarea") child.value = unescape(child.textContent);
        this.appendChild(child);
        if (/<[a-zA-Z]/.test(inner)) child.ingest(inner);
        if (tag.toLowerCase() === "select") {
          const chosen = child.querySelector("option[selected]") || child.querySelector("option");
          child.value = chosen ? chosen.getAttribute("value") ?? chosen.textContent : "";
        }
        cursor = closeAt >= 0 ? closeAt + tag.length + 3 : source.length;
      }
    }

    setAttribute(name, value) {
      const str = String(value);
      this.attrs.set(name, str);
      if (name === "id") this.id = str;
      if (name === "class") this.className = str;
      if (name === "value") this.value = unescape(str);
      if (name === "disabled") this.disabled = true;
      if (name === "hidden") this.hidden = true;
      if (name.startsWith("data-")) {
        this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = str;
      }
    }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    removeAttribute(name) {
      this.attrs.delete(name);
      if (name === "disabled") this.disabled = false;
    }

    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      child.isConnected = true;
      return child;
    }
    after(node) {
      if (!this.parentNode) return;
      const at = this.parentNode.children.indexOf(this);
      node.parentNode = this.parentNode;
      this.parentNode.children.splice(at + 1, 0, node);
      node.isConnected = true;
    }
    remove() {
      if (!this.parentNode) return;
      this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      this.parentNode = null;
      this.isConnected = false;
    }
    contains(node) {
      let current = node;
      while (current) {
        if (current === this) return true;
        current = current.parentNode;
      }
      return false;
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      event.target = event.target || this;
      event.currentTarget = this;
      const pending = [];
      for (const fn of [...(this._listeners.get(event.type) || [])]) pending.push(fn(event));
      return Promise.all(pending);
    }
    click() { return this.dispatchEvent({ type: "click", target: this, preventDefault() {} }); }

    matches(selector) {
      return selector.split(",").some((part) => this.matchesOne(part.trim()));
    }
    matchesOne(selector) {
      if (!selector) return false;
      if (selector === ":scope") return true;
      const enabled = /^([a-zA-Z][\w-]*)?:enabled$/.exec(selector);
      if (enabled) return (!enabled[1] || this.localName === enabled[1].toLowerCase()) && !this.disabled;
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
    get parentElement() { return this.parentNode; }

    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    querySelectorAll(selector) {
      const groups = selector.split(",").map((part) => part.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const child of node.children) {
          if (groups.some((group) => child.matchesPath(group, this))) out.push(child);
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
        while (node && node !== root) {
          if (node.matchesOne(part)) break;
          node = node.parentNode;
        }
        if (!node || node === root || !node.matchesOne(part)) return false;
        node = node.parentNode;
      }
      return true;
    }

    focus() { doc.activeElement = this; }
    getBoundingClientRect() { return { left: 0 }; }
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
    addEventListener() {},
  };

  return { doc, body, view };
}

const field = (id, pointer, value, extra = {}) => ({
  field_id: id, normalized_value: value, extraction_status: "extracted", review_status: "PENDING",
  source_region: { json_pointer: pointer }, display_text_escaped: String(value ?? ""), ...extra,
});

const json = (status, body) => ({ ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body });

const session = new Map();
const cases = new Map();
const uploads = [];

const dom = createFakeDom();
globalThis.document = dom.doc;
globalThis.window = { scrollTo() {}, addEventListener() {}, matchMedia: () => ({ matches: true }) };
globalThis.location = { origin: "http://verdict.test", hash: "#/verify", search: "", hostname: "verdict.test", replace() {} };
globalThis.matchMedia = () => ({ matches: true });
globalThis.sessionStorage = {
  getItem: (key) => session.get(key) ?? null,
  setItem: (key, value) => session.set(key, String(value)),
  removeItem: (key) => session.delete(key),
};
globalThis.fetch = async (url, options = {}) => {
  const path = new URL(url, "http://verdict.test").pathname;
  const method = options.method || "GET";
  if (path === "/v1/loans" && method === "POST") return json(200, { loan_id: "loan-upload" });
  const loanMatch = path.match(/^\/v1\/loans\/([^/]+)(.*)$/);
  if (loanMatch) {
    const loanId = loanMatch[1];
    const rest = loanMatch[2];
    const current = cases.get(loanId) || {};
    if (rest === "" || rest === "/") return json(200, { loan_id: loanId, external_ref: "SYN-1", readiness: "HELD", version: 1 });
    if (rest === "/artifacts" && method === "GET") return json(200, { items: current.artifacts || [] });
    if (rest === "/artifacts" && method === "POST") {
      const artifact = { artifact_id: "art-new-le", kind: "loan_estimate", state: "APPLIED", field_count: 1 };
      current.artifacts = [...(current.artifacts || []), artifact];
      cases.set(loanId, current);
      uploads.push(artifact);
      return json(200, artifact);
    }
    if (rest.startsWith("/documents/compare")) return json(200, current.comparison);
    if (rest === "/financial-outcome") return json(200, { questions: current.questions || [], discrepancies: current.discrepancies || [] });
    if (rest === "/questions" && method === "POST") {
      const body = JSON.parse(options.body);
      const question = { question_id: "q-1", question_text: body.question_text, discrepancy: {
        discrepancy_id: "d-1", field_id: body.evidence_link.field_id, artifact_id: body.evidence_link.artifact_id,
      } };
      current.questions = [...(current.questions || []), question];
      current.discrepancies = [...(current.discrepancies || []), {
        field_id: body.evidence_link.field_id, artifact_id: body.evidence_link.artifact_id, question_id: "q-1",
        original_value: body.evidence_link.original_value, revised_value: body.evidence_link.revised_value,
      }];
      cases.set(loanId, current);
      return json(200, question);
    }
    if (rest === "/evaluations") {
      if (current.evaluationsFail) return json(503, { message: "unavailable" });
      return json(200, { items: current.evaluations || [] });
    }
  }
  const evidenceMatch = path.match(/^\/v1\/artifacts\/([^/]+)\/evidence$/);
  if (evidenceMatch) {
    const artifactId = evidenceMatch[1];
    for (const current of cases.values()) {
      if (current.evidence?.[artifactId]) return json(200, current.evidence[artifactId]);
    }
    return json(200, { loan_id: "loan-1", artifact_id: artifactId, kind: "loan_estimate", fields: [] });
  }
  const fieldMatch = path.match(/^\/v1\/artifacts\/([^/]+)\/fields\/([^/]+)$/);
  if (fieldMatch && method === "PATCH") return json(200, { ok: true });
  const evalMatch = path.match(/^\/v1\/evaluations\/([^/]+)$/);
  if (evalMatch) {
    for (const current of cases.values()) {
      if (current.evaluationReads?.[evalMatch[1]] === "fail") return json(503, { message: "evaluation unavailable" });
      if (current.evaluationReads?.[evalMatch[1]]) return json(200, current.evaluationReads[evalMatch[1]]);
    }
    return json(503, { message: "evaluation unavailable" });
  }
  return json(200, { items: [] });
};

const core = await import("../../frontend/shared/ws/core.js");
core.store.me = {
  tenant_id: "t1", principal_id: "p1", role: "closer",
  permissions: ["loan.create", "loan.read", "artifact.upload"],
  actions: ["loan.create", "loan.read", "artifact.upload"],
};
const { viewVerify } = await import("../../frontend/shared/ws/screens/verify.js");
const record = await import("../../frontend/shared/ws/screens/investigation-record.js");

const resumeKey = "verdict.verify.resume.v1.t1.p1";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, ms = 2500) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await pause(40);
  }
  throw new Error("timed out");
}

function typeInto(id, value) {
  const input = document.getElementById(id);
  assert.ok(input, id);
  input.value = value;
  return input.dispatchEvent({ type: "input", target: input, currentTarget: input });
}

test("uploading a new Loan Estimate forgets the previous comparison", async () => {
  location.hash = "#/verify";
  cases.set("loan-upload", { artifacts: [], evidence: { "art-new-le": {
    loan_id: "loan-upload", artifact_id: "art-new-le", kind: "loan_estimate",
    fields: [field("fld-apr", "/loan_estimate/apr_pct", "6.5")],
  } } });
  await viewVerify("1");
  const ref = document.getElementById("loan-ref");
  ref.value = "SYN-VERIFY-1";
  await document.getElementById("verify-create-loan").click();
  await waitFor(() => document.getElementById("verify-upload-le-btn"));
  sessionStorage.setItem(resumeKey, JSON.stringify({
    loanId: "loan-upload", doc1ArtifactId: "art-old-1", doc2ArtifactId: "art-old-2",
  }));
  const file = document.getElementById("le-file");
  file.files = [{ name: "estimate.pdf", size: 120, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }];
  await document.getElementById("verify-upload-le-btn").click();
  await waitFor(() => sessionStorage.getItem(resumeKey) == null || document.getElementById("verify-continue-step2"));
  assert.equal(sessionStorage.getItem(resumeKey), null);
});

test("attention cards name a fee the way the amounts table does", async () => {
  location.hash = "#/verify";
  const fields = [
    field("fld-fee-label", "/loan_estimate/fees/0/label", "Origination"),
    field("fld-fee-amt", "/loan_estimate/fees/0/amount_minor", 125000, { extraction_status: "ambiguous" }),
    field("fld-apr", "/loan_estimate/apr_pct", "6.5"),
  ];
  cases.set("loan-fee", {
    artifacts: [{ artifact_id: "art-fee", kind: "loan_estimate", state: "APPLIED", field_count: 3 }],
    evidence: { "art-fee": { loan_id: "loan-fee", artifact_id: "art-fee", kind: "loan_estimate", fields } },
  });
  await viewVerify("loan-fee");
  await viewVerify("3");
  await waitFor(() => dom.view.innerHTML.includes("verify-resolve-form"));
  assert.match(dom.view.innerHTML, /Origination · Amount/);
  assert.doesNotMatch(dom.view.innerHTML, /Fees · 0 · Amount/);
});

test("the largest amount change counts a fee only the second document charges", async () => {
  location.hash = "#/verify";
  const comparison = {
    loan_id: "loan-diff", artifact1: "art-le", artifact2: "art-cd",
    changed: [{ json_pointer: "/loan_estimate/loan_amount_minor", label: "Loan amount", before: 40000000, after: 40001000,
      before_status: "extracted", after_status: "extracted" }],
    added: [{ json_pointer: "/closing_disclosure/fees/1/amount_minor", label: "Courier fee", value: 50000, extraction_status: "extracted" }],
    removed: [], summary: { changed: 1, added: 1, removed: 0 },
  };
  cases.set("loan-diff", {
    artifacts: [
      { artifact_id: "art-le", kind: "loan_estimate", state: "APPLIED", field_count: 1 },
      { artifact_id: "art-cd", kind: "closing_disclosure", state: "APPLIED", field_count: 1 },
    ],
    comparison,
    evidence: {
      "art-le": { loan_id: "loan-diff", artifact_id: "art-le", kind: "loan_estimate", fields: [] },
      "art-cd": { loan_id: "loan-diff", artifact_id: "art-cd", kind: "closing_disclosure", fields: [] },
    },
  });
  await viewVerify("loan-diff");
  await viewVerify("6");
  await waitFor(() => dom.view.innerHTML.includes("Financial differences"));
  assert.match(dom.view.innerHTML, /largest individual amount change is a new fee, Courier fee/);
  assert.doesNotMatch(dom.view.innerHTML, /largest individual amount change is Loan amount/);
});

test("unsaved correction text survives a redraw and is forgotten after the field is saved", async () => {
  location.hash = "#/verify";
  const fields = [
    field("fld-rate", "/loan_estimate/note_rate_pct", "6.5", { extraction_status: "ambiguous" }),
    field("fld-apr", "/loan_estimate/apr_pct", "6.625"),
  ];
  cases.set("loan-draft", {
    artifacts: [{ artifact_id: "art-draft", kind: "loan_estimate", state: "APPLIED", field_count: 2 }],
    evidence: { "art-draft": { loan_id: "loan-draft", artifact_id: "art-draft", kind: "loan_estimate", fields } },
  });
  await viewVerify("loan-draft");
  await viewVerify("3");
  await waitFor(() => document.getElementById("verify-field-fld-rate"));
  await typeInto("verify-field-fld-rate", `6.4 <draft> & "x"`);
  await document.getElementById("verify-confirm-all").click();
  await waitFor(() => document.getElementById("verify-field-fld-rate")?.value.includes("draft"));
  assert.equal(document.getElementById("verify-field-fld-rate").value, `6.4 <draft> & "x"`);
  assert.match(dom.view.innerHTML, /value="6.4 &lt;draft&gt; &amp; &quot;x&quot;"/);
  await viewVerify("2");
  await viewVerify("3");
  await waitFor(() => document.getElementById("verify-field-fld-rate"));
  assert.equal(document.getElementById("verify-field-fld-rate").value, `6.4 <draft> & "x"`);
  const save = document.querySelectorAll("[data-field-id]").find((btn) => btn.dataset.action === "correct" && btn.dataset.fieldId === "fld-rate");
  await save.click();
  await waitFor(() => document.getElementById("verify-field-fld-rate") && document.getElementById("verify-field-fld-rate").value === "");
  assert.equal(document.getElementById("verify-field-fld-rate").value, "");
});

test("step 8 keeps the chosen field and description until the discrepancy is saved", async () => {
  location.hash = "#/verify";
  const pointer = "/closing_disclosure/loan_amount_minor";
  const comparison = {
    loan_id: "loan-disc", artifact1: "art-le2", artifact2: "art-cd2",
    changed: [{ json_pointer: pointer, label: "Loan amount", before: 40000000, after: 41000000,
      before_status: "extracted", after_status: "extracted" }],
    added: [], removed: [], summary: { changed: 1, added: 0, removed: 0 },
  };
  cases.set("loan-disc", {
    artifacts: [
      { artifact_id: "art-le2", kind: "loan_estimate", state: "APPLIED", field_count: 1 },
      { artifact_id: "art-cd2", kind: "closing_disclosure", state: "APPLIED", field_count: 1 },
    ],
    comparison,
    evidence: {
      "art-le2": { loan_id: "loan-disc", artifact_id: "art-le2", kind: "loan_estimate", fields: [] },
      "art-cd2": { loan_id: "loan-disc", artifact_id: "art-cd2", kind: "closing_disclosure", fields: [
        field("fld-amt", pointer, 41000000),
      ] },
    },
  });
  await viewVerify("loan-disc");
  await viewVerify("8");
  await waitFor(() => document.getElementById("verify-discrepancy-field"));
  const select = document.getElementById("verify-discrepancy-field");
  select.value = pointer;
  await select.dispatchEvent({ type: "change", target: select, currentTarget: select });
  await typeInto("verify-discrepancy", "The amount rose without a revised disclosure.");
  await viewVerify("7");
  await viewVerify("8");
  await waitFor(() => document.getElementById("verify-discrepancy"));
  assert.equal(document.getElementById("verify-discrepancy").value, "The amount rose without a revised disclosure.");
  assert.equal(document.getElementById("verify-discrepancy-field").value, pointer);
  assert.match(document.getElementById("verify-discrepancy-values").innerHTML, /Original .* · Comparison /);
  const form = document.getElementById("verify-discrepancies-form");
  await form.dispatchEvent({ type: "submit", preventDefault() {}, target: form, currentTarget: form });
  await waitFor(() => document.getElementById("verify-discrepancy") && document.getElementById("verify-discrepancy").value === "");
  assert.equal(document.getElementById("verify-discrepancy").value, "");
  assert.equal(document.getElementById("verify-discrepancy-field").value, "");
});

test("a failed evaluation read is shown as an error, not as no reconciliation", async () => {
  const host = document.createElement("section");
  host.setAttribute("data-evals", "");
  document.body.appendChild(host);
  document.querySelector = (selector) => selector === "[data-evals]" ? host : dom.doc.querySelector(selector);
  cases.set("loan-eval", {
    evaluations: [{ evaluation_id: "eval-1" }],
    evaluationReads: { "eval-1": "fail" },
  });
  try {
    await record.fillEvaluations({ loan: { loan_id: "loan-eval" }, evaluation: { evaluation_id: "eval-1" } });
    assert.match(host.innerHTML, /Try again/);
    assert.doesNotMatch(host.innerHTML, /No reconciliation has been recorded/);
  } finally {
    document.querySelector = (selector) => dom.doc.querySelector(selector);
    host.remove();
  }
});

test("unchecked correction figures say they were not checked on this version", async () => {
  const blank = record.correction({
    loan: { version: 2, readiness: "COLLECTING", snapshot: { cure_credit_minor: 0 }, workflow: {} },
    proposals: [], evaluation: null, tasks: [], findings: [],
  }, {});
  assert.match(blank, /Outstanding shortfall<\/span><strong class="num">—<\/strong><small>Not checked on this version/);
  assert.match(blank, /Finance-charge understatement<\/span><strong class="num">—<\/strong>/);
  assert.match(blank, /<dt>Shortfall<\/dt><dd class="num">—<\/dd>/);
  assert.doesNotMatch(blank, /Covered by the record/);
  assert.doesNotMatch(blank, /class="is-ok"><span>Outstanding shortfall/);
  assert.doesNotMatch(blank, /class="is-bad"><span>Outstanding shortfall/);
  const checked = record.correction({
    loan: { version: 2, readiness: "HELD", snapshot: { cure_credit_minor: 0 }, workflow: {} },
    proposals: [], findings: [],
    evaluation: { evaluation_id: "e1", amounts: { trid_cure_minor: 0, trid_cure_shortfall_minor: 0, finance_charge_understatement_minor: 0 } },
    tasks: [],
  }, {});
  assert.match(checked, /Covered by the record/);
  assert.match(checked, /\$0\.00/);
});

test("a check that could not run is not reported as a covered cure or a zero understatement", () => {
  const page = (amounts) => record.correction({
    loan: { version: 2, readiness: "HELD", snapshot: { cure_credit_minor: 0 }, workflow: {} },
    proposals: [], tasks: [], findings: [{ rule_id: "TRID_CURE", status: "UNKNOWN", blocking: true }],
    evaluation: { evaluation_id: "e1", amounts },
  }, { prepare: true });
  const noFeeCheck = page({ finance_charge_understatement_minor: 12_300 });
  assert.doesNotMatch(noFeeCheck, /already (equals|covers)|figures are covered/);
  assert.match(noFeeCheck, /data-action="prepare"/);
  assert.match(noFeeCheck, /class="is-bad"><span>Finance-charge understatement<\/span><strong class="num">\$123\.00/);
  const noFinanceCheck = page({ trid_cure_minor: 0, trid_cure_shortfall_minor: 0 });
  assert.match(noFinanceCheck, /already equals/);
  assert.match(noFinanceCheck, /Finance-charge understatement<\/span><strong class="num">—<\/strong><small>Not checked on this version/);
});

test("an expired unanswered request is labelled expired, and the newest request wins", async () => {
  const loan = { loan_id: "loan-abc", version: 2, readiness: "HELD",
    workflow: { missing_information: [] }, snapshot: { disclosures: { le: {}, cd: {} } } };
  const expiredOnly = record.documents({
    loan, artifacts: [],
    findings: [{ finding_id: "f-exp", rule_id: "TITLE_FEE", status: "UNKNOWN", blocking: true }],
    tasks: [{ task_id: "t-old", finding_id: "f-exp", kind: "TITLE_FEE_REVISION", state: "EXPIRED",
      created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-08T00:00:00Z", submissions: [] }],
  });
  assert.match(expiredOnly, /Expired · request again/);
  assert.doesNotMatch(expiredOnly, /unres__state">Requested</);
  const newerOpen = record.documents({
    loan, artifacts: [],
    findings: [{ finding_id: "f-mix", rule_id: "TITLE_FEE", status: "UNKNOWN", blocking: true }],
    tasks: [
      { task_id: "t-expired", finding_id: "f-mix", kind: "TITLE_FEE_REVISION", state: "EXPIRED",
        created_at: "2026-01-01T00:00:00Z", expires_at: "2026-01-08T00:00:00Z", submissions: [] },
      { task_id: "t-open", finding_id: "f-mix", kind: "TITLE_FEE_REVISION", state: "INVITED",
        created_at: "2026-02-01T00:00:00Z", expires_at: "2026-02-08T00:00:00Z", submissions: [] },
    ],
  });
  assert.match(newerOpen, /unres__state">Requested</);
  assert.doesNotMatch(newerOpen, /Expired · request again/);
});
