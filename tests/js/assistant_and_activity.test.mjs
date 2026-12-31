// Assistant review, activity search, and scenario comparison faults.
//
// Run: node --test tests/js/assistant_and_activity.test.mjs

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
      this.checked = false;
      this.open = false;
      this.value = "";
      this.scrolls = 0;
      this.tabIndex = 0;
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
      if (name === "open") this.open = true;
      if (name === "checked") this.checked = true;
      if (name.startsWith("data-")) {
        this.dataset[name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase())] = str;
      }
    }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    hasAttribute(name) { return this.attrs.has(name); }
    removeAttribute(name) {
      this.attrs.delete(name);
      if (name === "disabled") this.disabled = false;
      if (name === "hidden") this.hidden = false;
    }

    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const node of nodes) if (node && typeof node === "object") this.appendChild(node);
    }
    replaceChildren(...nodes) {
      this.children = [];
      this._html = "";
      for (const node of nodes) this.appendChild(node);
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

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      event.target = event.target || this;
      let node = this;
      const pending = [];
      while (node) {
        event.currentTarget = node;
        for (const fn of [...(node._listeners.get(event.type) || [])]) pending.push(fn(event));
        node = node.parentNode;
      }
      return Promise.all(pending);
    }
    click() { return this.dispatchEvent({ type: "click", target: this, preventDefault() {} }); }

    matches(selector) {
      return selector.split(",").some((part) => this.matchesOne(part.trim()));
    }
    matchesOne(selector) {
      if (!selector) return false;
      if (selector === ":scope") return true;
      let rest = selector;
      const tag = /^[a-zA-Z][\w-]*/.exec(rest);
      if (tag) {
        if (this.localName !== tag[0].toLowerCase()) return false;
        rest = rest.slice(tag[0].length);
      }
      while (rest) {
        if (rest.startsWith(":checked")) {
          if (!this.checked) return false;
          rest = rest.slice(8);
          continue;
        }
        if (rest.startsWith("#")) {
          const id = /^#([\w-]+)/.exec(rest);
          if (!id || this.id !== id[1]) return false;
          rest = rest.slice(id[0].length);
          continue;
        }
        if (rest.startsWith(".")) {
          const cls = /^\.([\w-]+)/.exec(rest);
          if (!cls || !this.classList.contains(cls[1])) return false;
          rest = rest.slice(cls[0].length);
          continue;
        }
        const attr = /^\[([\w:.-]+)(?:="([^"]*)")?\]/.exec(rest);
        if (attr) {
          if (!this.attrs.has(attr[1]) || (attr[2] !== undefined && this.attrs.get(attr[1]) !== attr[2])) return false;
          rest = rest.slice(attr[0].length);
          continue;
        }
        return false;
      }
      return Boolean(tag || selector);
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
    scrollIntoView() { this.scrolls += 1; }
    getBoundingClientRect() { return { left: 1, right: 0 }; }
    get elements() {
      const named = {};
      for (const input of this.querySelectorAll("input")) {
        const name = input.getAttribute("name");
        if (name) named[name] = input;
      }
      return named;
    }
    reset() {
      for (const input of this.querySelectorAll("input")) input.value = "";
    }
    requestSubmit() { return this.dispatchEvent({ type: "submit", target: this, preventDefault() {} }); }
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

const json = (status, body) => ({
  ok: status < 300, status, headers: { get: () => "application/json" },
  text: async () => JSON.stringify(body), json: async () => body,
});

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, ms = 2500) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return;
    await pause(20);
  }
  throw new Error("timed out");
}

const session = new Map();
const dom = createFakeDom();
globalThis.document = dom.doc;
globalThis.window = { scrollTo() {}, addEventListener() {}, matchMedia: () => ({ matches: true }) };
globalThis.location = new URL("http://verdict.test/app.html#/loans/loan-1/agent");
globalThis.matchMedia = () => ({ matches: true });
globalThis.sessionStorage = {
  getItem: (key) => session.get(key) ?? null,
  setItem: (key, value) => session.set(key, String(value)),
  removeItem: (key) => session.delete(key),
};
globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value ?? text; } };
globalThis.FormData = class {
  constructor(form) { this.form = form; }
  *[Symbol.iterator]() {
    for (const input of this.form.querySelectorAll("input")) {
      const name = input.getAttribute("name");
      if (name) yield [name, input.value];
    }
  }
};

const core = await import("../../frontend/shared/ws/core.js");
core.store.me = {
  tenant_id: "t1", principal_id: "p1", role: "closer",
  actions: ["agent.run", "agent.read", "review.annotate", "loan.read"],
};

const { evidenceAgent, fillEvidenceAgent } = await import("../../frontend/shared/ws/screens/evidence-agent.js");
const { viewActivity } = await import("../../frontend/shared/ws/screens/activity.js");
const { wireScenario } = await import("../../frontend/shared/ws/screens/scenario.js");

const loan = {
  loan_id: "loan-1", external_ref: "SYN-1", version: 4, readiness: "HELD",
  snapshot: { disclosures: { cd: { disclosed: {}, fees: [] } } },
};
const agentData = { loan, findings: [], tasks: [], artifacts: [], evaluation: null };
const report = (runId, version) => ({
  run_id: runId, loan_id: "loan-1", loan_reference: "SYN-1", loan_version: version,
  status: "HUMAN_REVIEW", created_at: "2026-12-01", report_hash: "hash-" + runId,
  financial: { amounts: {}, apr: {}, findings: [], evaluation_id: "e1" },
  model_review: {
    assessment: "Held.", observations: [{ interpretation: "Fee cited", field_ids: ["fld-1"], claim_type: "SOURCE" }],
    conflicts: [], missing: [], actions: ["Inspect the fee."], limitations: [],
  },
  evidence: [], artifacts: [], server_gaps: [], outstanding_tasks: [],
  audit: { valid: true, checked: 1 }, contradictions: { items: [] },
});

let answer = async () => json(200, { items: [] });
globalThis.fetch = async (url, options = {}) => answer(new URL(url, "http://verdict.test"), options);

async function mountAgent(runs, reports) {
  answer = async (url, options) => {
    const path = url.pathname;
    if (path.endsWith("/audit/verify")) return json(200, { valid: true, checked: 1 });
    if (path.endsWith("/contradictions")) return json(200, { summary: { total: 0 }, items: [] });
    if (path === "/v1/agent-runs") return json(200, { items: runs });
    const runMatch = path.match(/^\/v1\/agent-runs\/([^/]+)(.*)$/);
    if (runMatch) {
      const runId = runMatch[1];
      const rest = runMatch[2];
      if (rest === "/report") return reports[runId] ? json(200, reports[runId]) : json(404, { message: "missing" });
      if (rest === "/claim-reviews" && (options.method || "GET") === "GET") {
        return json(200, { items: reports[runId]?.reviews || [], summary: reports[runId]?.summary });
      }
      if (rest === "/claim-reviews" && options.method === "POST") {
        const body = JSON.parse(options.body);
        reports[runId].reviews = [...(reports[runId].reviews || []), {
          ...body, reviewer_principal_id: "p1", created_at: "2026-12-02",
        }];
        reports[runId].summary = { reviewed: 1, claims: 1, DIRECTLY_SUPPORTED: 0, PARTIALLY_SUPPORTED: 0,
          UNSUPPORTED: 1, CONTRADICTED: 0, UNABLE_TO_VERIFY: 0 };
        return json(201, reports[runId].reviews.at(-1));
      }
      if (rest === "/cancel") return json(200, { state: "CANCELLED" });
      return json(200, { run_id: runId, state: "COMPLETED", terminal: true, invocations: [], steps_used: 1, max_steps: 60 });
    }
    if (path === "/v1/loans/loan-1") return json(200, loan);
    if (path === "/v1/agent-runs" || path === "/v1/agent-runs/") return json(200, { items: runs });
    if (path === "/mcp") {
      await new Promise((_, reject) => {
        const timer = setTimeout(() => {}, 30_000);
        options.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    }
    if (path === "/v1/agent-runs" && options.method === "POST") {
      return json(200, { run_id: "run-live", run_token: "tok", loan_version_at_start: 4, max_steps: 60, steps_used: 0 });
    }
    return json(200, { items: [] });
  };
  const created = [];
  const previous = answer;
  answer = async (url, options) => {
    if (url.pathname === "/v1/agent-runs" && (options.method || "GET") === "POST") {
      created.push(JSON.parse(options.body));
      return json(200, { run_id: "run-live", run_token: "tok", loan_version_at_start: 4, max_steps: 60, steps_used: 0 });
    }
    return previous(url, options);
  };
  dom.view.innerHTML = evidenceAgent(agentData);
  await fillEvidenceAgent(agentData);
  if (runs.length) await waitFor(() => document.querySelector("[data-ea-history]")?.innerHTML.includes("Open record"));
  return created;
}

test("stopping a review compares it with the case version on the page", async () => {
  const saved = report("run-saved", 4);
  await mountAgent([{
    run_id: "run-saved", agent_kind: "external_mcp", network_name: "verdict-evidence-review",
    state: "COMPLETED", loan_version_at_start: 4, created_at: "2026-12-01",
  }], { "run-saved": saved });
  const host = document.querySelector("[data-evidence-agent]");
  host.querySelector("[data-ea-model]").value = "test-model";
  host.querySelector("[data-ea-key]").value = "synthetic-key";
  host.querySelector("[data-ea-consent]").checked = true;
  host.querySelector("[data-ea-consent]").dispatchEvent({ type: "change", target: host.querySelector("[data-ea-consent]") });
  host.querySelector("[data-ea-start]").click();
  await waitFor(() => host.querySelector("[data-ea-stop]") && !host.querySelector("[data-ea-stop]").hidden);
  await host.querySelector("[data-ea-stop]").click();
  await waitFor(() => host.querySelector("[data-ea-stop]")?.hidden
    && host.querySelector("[data-ea-history]")?.innerHTML.includes("run-saved"));
  const stale = host.querySelector("[data-ea-stale]")?.innerHTML || "";
  assert.doesNotMatch(stale, /version undefined/);
  assert.doesNotMatch(stale, /Investigation is historical/);
});

test("reopening Inspect claim keeps an unsaved classification and note", async () => {
  const saved = report("run-claim", 4);
  await mountAgent([{
    run_id: "run-claim", agent_kind: "external_mcp", network_name: "verdict-evidence-review",
    state: "COMPLETED", loan_version_at_start: 4, created_at: "2026-12-01",
  }], { "run-claim": saved });
  const host = document.querySelector("[data-evidence-agent]");
  await waitFor(() => host.querySelector("[data-ea-claim]"));
  await host.querySelector("[data-ea-claim]").click();
  await waitFor(() => host.querySelector("[data-ea-review-form]"));
  host.querySelector('input[name="classification"][value="UNSUPPORTED"]').checked = true;
  host.querySelector('textarea[name="note"]').value = "Need the fee worksheet.";
  await host.querySelector("[data-ea-claim]").click();
  await host.querySelector("[data-ea-claim]").click();
  await waitFor(() => host.querySelector("[data-ea-review-form]"));
  assert.equal(host.querySelector('input[name="classification"][value="UNSUPPORTED"]').checked, true);
  assert.equal(host.querySelector('textarea[name="note"]').value, "Need the fee worksheet.");
  const form = host.querySelector("[data-ea-review-form]");
  await form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await waitFor(() => (host.querySelector("[data-ea-claim-panel]")?.innerHTML || "").includes("Latest review"));
  assert.equal(host.querySelector('input[name="classification"][value="UNSUPPORTED"]').checked, true);
  assert.equal(host.querySelector('textarea[name="note"]').value, "Need the fee worksheet.");
  host.querySelector('textarea[name="note"]').value = "Changed after save.";
  await host.querySelector("[data-ea-claim]").click();
  await host.querySelector("[data-ea-claim]").click();
  await waitFor(() => host.querySelector('textarea[name="note"]'));
  assert.equal(host.querySelector('textarea[name="note"]').value, "Changed after save.");
});

test("Start a review on the current revision opens Advanced and focuses consent", async () => {
  const saved = report("run-old", 3);
  const created = await mountAgent([{
    run_id: "run-old", agent_kind: "external_mcp", network_name: "verdict-evidence-review",
    state: "COMPLETED", loan_version_at_start: 3, created_at: "2026-12-01",
  }], { "run-old": saved });
  const host = document.querySelector("[data-evidence-agent]");
  await waitFor(() => host.querySelector("[data-ea-rerun]"));
  const hash = location.hash;
  await host.querySelector("[data-ea-rerun]").click();
  const advanced = host.querySelector(".ea__advanced");
  const consent = host.querySelector("[data-ea-consent]");
  assert.equal(advanced.open, true);
  assert.equal(document.activeElement, consent);
  assert.ok(consent.scrolls > 0);
  assert.equal(location.hash, hash);
  assert.equal(created.length, 0);
});

test("when Stop run disappears and Advanced is closed, focus moves to its summary", async () => {
  const saved = report("run-saved-2", 4);
  await mountAgent([{
    run_id: "run-saved-2", agent_kind: "external_mcp", network_name: "verdict-evidence-review",
    state: "COMPLETED", loan_version_at_start: 4, created_at: "2026-12-01",
  }], { "run-saved-2": saved });
  const host = document.querySelector("[data-evidence-agent]");
  const advanced = host.querySelector(".ea__advanced");
  host.querySelector("[data-ea-model]").value = "test-model";
  host.querySelector("[data-ea-key]").value = "synthetic-key";
  host.querySelector("[data-ea-consent]").checked = true;
  host.querySelector("[data-ea-consent]").dispatchEvent({ type: "change", target: host.querySelector("[data-ea-consent]") });
  advanced.open = true;
  host.querySelector("[data-ea-start]").click();
  await waitFor(() => host.querySelector("[data-ea-stop]") && !host.querySelector("[data-ea-stop]").hidden);
  advanced.open = false;
  host.querySelector("[data-ea-stop]").focus();
  await host.querySelector("[data-ea-stop]").click();
  await waitFor(() => host.querySelector("[data-ea-stop]").hidden);
  assert.equal(advanced.open, false);
  assert.equal(document.activeElement, advanced.querySelector("summary"));
});

test("missing shortfall and finance-charge understatement stay unavailable", async () => {
  core.setRoute("activity");
  const item = { loan_id: "loan-miss", external_ref: "SYN-M", version: 2, readiness: "HELD", closing_date: "2026-12-15" };
  answer = async (url) => {
    const path = url.pathname;
    if (path === "/v1/portfolio") return json(200, { items: [item] });
    if (path === "/v1/dashboard") return json(200, { recent_events: [] });
    if (path === "/v1/loans/loan-miss") return json(200, { ...item, latest_evaluation_id: "e-miss", product_type: "purchase", snapshot: {} });
    if (path === "/v1/evaluations/e-miss") return json(200, { evaluation_id: "e-miss", amounts: { trid_cure_minor: 61500 }, apr: {}, findings: [] });
    if (path.endsWith("/tasks") || path.endsWith("/proposals") || path.endsWith("/artifacts")) return json(200, { items: [] });
    if (path.includes("/audit")) return json(200, { items: [], actor_names: {} });
    return json(200, { items: [] });
  };
  await viewActivity();
  await document.querySelector("[data-case]").click();
  await waitFor(() => document.querySelector(".record"));
  const html = document.querySelector(".record").innerHTML;
  assert.match(html, /<dt>Shortfall<\/dt><dd class="num">—<\/dd>/);
  assert.match(html, /<dt>Finance-charge understatement<\/dt><dd class="num">—<\/dd>/);
  assert.doesNotMatch(html, /Shortfall<\/dt><dd class="num">\$0\.00/);
});

test("typed search text returns after a case is opened and is not applied", async () => {
  core.setRoute("activity");
  const item = { loan_id: "loan-q", external_ref: "SYN-Q", version: 1, readiness: "HELD", closing_date: "2026-12-15" };
  const queries = [];
  answer = async (url) => {
    const path = url.pathname;
    if (path === "/v1/portfolio") {
      queries.push(url.searchParams.get("q") || "");
      return json(200, { items: [item] });
    }
    if (path === "/v1/dashboard") return json(200, { recent_events: [] });
    if (path === "/v1/loans/loan-q") return json(200, { ...item, latest_evaluation_id: null, product_type: "purchase", snapshot: {} });
    if (path.endsWith("/tasks") || path.endsWith("/proposals") || path.endsWith("/artifacts")) return json(200, { items: [] });
    if (path.includes("/audit")) return json(200, { items: [], actor_names: {} });
    return json(200, { items: [] });
  };
  await viewActivity();
  const box = document.querySelector('[data-search] [name="q"]');
  box.value = "typed-not-sent";
  await document.querySelector("[data-case]").click();
  await waitFor(() => document.querySelector(".record"));
  assert.equal(document.querySelector('[data-search] [name="q"]').value, "typed-not-sent");
  assert.ok(queries.every((q) => q !== "typed-not-sent"));
  const form = document.querySelector("[data-search]");
  form.querySelector('[name="q"]').value = "SYN-Q";
  await form.dispatchEvent({ type: "submit", target: form, preventDefault() {} });
  await waitFor(() => document.querySelector('[data-search] [name="q"]')?.value === "SYN-Q");
  assert.equal(queries.at(-1), "SYN-Q");
  await document.querySelector("[data-clear]").click();
  await waitFor(() => document.querySelector('[data-search] [name="q"]') && !document.querySelector("[data-clear]"));
  assert.equal(document.querySelector('[data-search] [name="q"]').value, "");
});

test("a failed correction preview says the scenario could not be compared", async () => {
  const host = document.createElement("div");
  host.setAttribute("data-scenario", "");
  dom.body.appendChild(host);
  const evaluation = {
    evaluation_id: "e1", is_current: true, loan_version: 4,
    findings: [{ finding_id: "f1", rule_id: "TRID_CURE" }],
  };
  const caseLoan = {
    loan_id: "loan-1", version: 4,
    snapshot: { cure_credit_minor: 0, loan: { principal_minor: 100000, note_rate_pct: "6.5" },
      disclosures: { cd: { disclosed: { finance_charge_minor: 1, apr_pct: "7", amount_financed_minor: 1 }, fees: [] } } },
  };
  answer = async (url, options) => {
    if (url.pathname.endsWith("/scenarios")) {
      return json(200, {
        loan_id: "loan-1", evaluation_id: "e1", loan_version: 4, status: "HELD",
        proposed_findings: [], affected_findings: [], line_items: [],
      });
    }
    if (url.pathname.endsWith("/correction-preview")) return json(503, { message: "preview unavailable" });
    return json(200, {});
  };
  wireScenario({ loan: caseLoan, evaluation, selected: "f1" }, true, () => {});
  host.querySelector("details").open = true;
  host.querySelector('[name="cure_credit_minor"]').value = "10.00";
  await host.querySelector("form").onsubmit({ preventDefault() {} });
  await waitFor(() => host.querySelector('[role="status"]').innerHTML.includes("Hypothetical")
    || host.querySelector('[role="status"]').innerHTML.includes("could not"));
  const text = host.querySelector('[role="status"]').innerHTML;
  assert.match(text, /could not be compared with the authorized correction/);
  assert.match(text, /[Pp]review again/);
  assert.doesNotMatch(text, /Exploration only/);
});
