// Fault tests for TASKS/wakeup.md (slow or briefly failing hosted server).
//
// Run: node --test tests/js/wakeup.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (path) => readFile(new URL(`../../frontend/${path}`, import.meta.url), "utf8");

function makeClassList() {
  const set = new Set();
  return {
    add: (...names) => names.forEach((n) => set.add(n)),
    remove: (...names) => names.forEach((n) => set.delete(n)),
    toggle: (name, force) => {
      if (force === undefined ? !set.has(name) : force) set.add(name);
      else set.delete(name);
    },
    contains: (name) => set.has(name),
    values: () => [...set],
  };
}

function makeNode(tag = "div") {
  const listeners = {};
  const attrs = new Map();
  let html = "";
  let text = "";
  const node = {
    tagName: tag.toUpperCase(),
    id: "", className: "", hidden: false, disabled: false, value: "", dataset: {}, style: {},
    children: [], classList: makeClassList(), focused: false,
    get innerHTML() { return html; },
    set innerHTML(value) {
      html = String(value);
      node._htmlWrites = (node._htmlWrites || 0) + 1;
      node._retryButton = html.includes("data-demo-retry") ? makeNode("button") : null;
    },
    get textContent() { return text; },
    set textContent(value) { text = String(value); },
    querySelector(selector) {
      if (selector === "[data-demo-retry]") return node._retryButton || node.querySelector?.custom?.(selector) || null;
      if (selector === ".persona__go") return node._go || (node._go = makeNode("span"));
      if (node._query) return node._query(selector);
      return null;
    },
    querySelectorAll(selector) {
      if (selector === "[data-persona]" || selector === "button") return node._buttons || [];
      return node._queryAll ? node._queryAll(selector) : [];
    },
    addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
    removeEventListener() {},
    dispatch(type, event = {}) { for (const fn of [...(listeners[type] || [])]) fn(event); },
    listeners,
    setAttribute(name, value) { attrs.set(name, String(value)); },
    getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null; },
    removeAttribute(name) { attrs.delete(name); },
    hasAttribute(name) { return attrs.has(name); },
    append(...children) { node.children.push(...children); },
    replaceChildren(...children) { node.children = children; node.textContent = ""; },
    focus() { node.focused = true; },
    click() { node.dispatch("click", { target: node, preventDefault() {} }); },
    remove() {},
    closest() { return null; },
  };
  return node;
}

function makeDocument() {
  const doc = {
    _nodes: new Map(),
    _missing: new Set(),
    _selectors: new Map(),
    _all: new Map(),
    documentElement: { dataset: {}, style: {} },
    activeElement: null,
    body: makeNode("body"),
    getElementById(id) {
      if (doc._missing.has(id)) return null;
      if (!doc._nodes.has(id)) doc._nodes.set(id, makeNode());
      return doc._nodes.get(id);
    },
    querySelector(selector) { return doc._selectors.get(selector) ?? null; },
    querySelectorAll(selector) { return doc._all.get(selector) || []; },
    createElement(tag) { return makeNode(tag); },
    addEventListener() {},
    removeEventListener() {},
  };
  return doc;
}

const documentStub = makeDocument();
const locationStub = {
  origin: "http://verdict.test", hash: "", search: "", hostname: "verdict.test",
  replace(to) { locationStub.replaced = to; }, reload() { locationStub.reloaded = true; },
};
globalThis.document = documentStub;
globalThis.location = locationStub;
globalThis.window = {
  scrollTo() {}, addEventListener() {}, removeEventListener() {},
  location: locationStub, VERDICT_CONFIG: undefined,
};

function resetPage() {
  documentStub._nodes = new Map();
  documentStub._missing = new Set();
  documentStub._selectors = new Map();
  documentStub._all = new Map();
  documentStub.documentElement.dataset = {};
  documentStub.body = makeNode("body");
  locationStub.hash = "";
  locationStub.search = "";
  locationStub.replaced = undefined;
  locationStub.reloaded = false;
}

function setNavigator(cookieEnabled = true) {
  Object.defineProperty(globalThis, "navigator", { value: { cookieEnabled }, configurable: true, writable: true });
}

function signinPage() {
  resetPage();
  const nodes = {
    "demo-personas": makeNode("section"),
    "demo-status": makeNode("div"),
    "demo-org": makeNode("span"),
    "demo-lede": makeNode("p"),
    "demo-people": makeNode("ol"),
    "panel-title": makeNode("h1"),
    "panel-eyebrow": makeNode("p"),
    "panel-lede": makeNode("p"),
    "tab-signin": makeNode("button"),
    "tab-invite": makeNode("button"),
    "pane-signin": makeNode("section"),
    "pane-invite": makeNode("section"),
    "notices": makeNode("div"),
    "signin-form": makeNode("form"),
    "invite-form": makeNode("form"),
    "tenant_id": makeNode("input"),
    "subject": makeNode("input"),
    "passphrase": makeNode("input"),
    "invitation_code": makeNode("input"),
    "new_passphrase": makeNode("input"),
    "form-error": makeNode("div"),
    "invite-error": makeNode("div"),
  };
  for (const [id, node] of Object.entries(nodes)) {
    node.id = id;
    documentStub._nodes.set(id, node);
  }
  nodes["demo-personas"].hidden = true;
  return nodes;
}

function timerHarness() {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 0;
  const tasks = new Map();
  globalThis.setTimeout = (fn, ms = 0, ...args) => {
    const id = ++nextId;
    tasks.set(id, { at: now + Math.max(0, Number(ms) || 0), fn, args, ms: Number(ms) || 0 });
    return id;
  };
  globalThis.clearTimeout = (id) => { tasks.delete(id); };
  const flush = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  async function advance(ms) {
    const target = now + ms;
    for (;;) {
      await flush();
      let next = null;
      for (const [id, task] of tasks) {
        if (task.at <= target && (!next || task.at < next.task.at || (task.at === next.task.at && id < next.id))) {
          next = { id, task };
        }
      }
      if (!next) break;
      tasks.delete(next.id);
      now = next.task.at;
      next.task.fn(...next.task.args);
      await flush();
    }
    now = target;
    await flush();
  }
  return {
    advance, flush, tasks,
    get now() { return now; },
    restore() { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; },
  };
}

async function importCore() {
  return import("../../frontend/shared/ws/core.js");
}

// ── Fault 1: /app.html boot paint and HTML 502 ──────────────────────────────

test("paint writes to #app before the shell mounts, then to #view without overwriting the shell", async () => {
  resetPage();
  const core = await importCore();
  const app = makeNode("div");
  documentStub._nodes.set("app", app);
  documentStub._missing.add("view");
  core.paint('<div class="loading">Opening the workspace</div>');
  assert.match(app.innerHTML, /Opening the workspace/);
  // A mounted shell has #view inside #app; painting must go there, not over the shell.
  const view = makeNode("main");
  documentStub._nodes.set("view", view);
  documentStub._missing.delete("view");
  app.innerHTML = '<div class="shell"><main id="view"></main></div>';
  core.paint("<p>Overview</p>");
  assert.equal(view.innerHTML, "<p>Overview</p>");
  assert.match(app.innerHTML, /class="shell"/);
  // Neither node: no throw.
  resetPage();
  documentStub._missing.add("app");
  documentStub._missing.add("view");
  assert.doesNotThrow(() => core.paint("<p>nowhere</p>"));
});

test("an HTML 502/503/504 becomes plain error words with a Reload button and no raw markup", async () => {
  const core = await importCore();
  for (const status of [502, 503, 504]) {
    const html = core.errorNotice({ code: "GATEWAY", status, message: `Request failed (${status})`, raw: "<!doctype html><html><body>Bad gateway</body></html>" }, { retry: "Reload" });
    assert.match(html, /server is not answering/i);
    assert.match(html, /Try again in a moment|waking up|briefly unavailable/i);
    assert.match(html, /<button[^>]*data-retry[^>]*>Reload<\/button>/);
    assert.doesNotMatch(html, /<!doctype|<html|<\/?body|Request failed|502|503|504/i);
  }
  const noRetry = core.errorNotice({ code: "GATEWAY", status: 502, message: "Request failed (502)" });
  assert.doesNotMatch(noRetry, /data-retry/);
});

// ── Fault 2: /signin.html retries and status ────────────────────────────────

test("a retryable workspace failure retries every 3s, shows waking once, then renders the people", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push({ url: String(url), at: timers.now });
    if (calls.length === 1) throw new TypeError("network down");
    if (calls.length === 2) return { ok: false, status: 503, json: async () => ({}) };
    return {
      ok: true, status: 200,
      json: async () => ({
        synthetic: true, status: "ready", organization: "Demo Org", hosted: false,
        cases: [{ persona: "closer", external_ref: "SYN-1", title: "A case" }],
        personas: [
          { key: "closer", display_name: "Casey Closer", role: "closer", purpose: "Closing specialist", subject: "closer", passphrase: "x" },
        ],
      }),
    };
  };
  try {
    const { mountDemoPersonas } = await import("../../frontend/lib/demo-personas.js");
    const mounted = mountDemoPersonas({ destination: () => "app.html" });
    await timers.flush();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].at, 0);
    assert.equal(nodes["demo-personas"].hidden, false);
    assert.match(nodes["demo-status"].innerHTML, /The demonstration is waking up\. This can take a few seconds\./);
    const writesAfterFirstFailure = nodes["demo-status"]._htmlWrites;
    assert.equal(writesAfterFirstFailure, 1);
    assert.equal(documentStub.body.classList.contains("demo-status-only"), true);

    await timers.advance(2999);
    assert.equal(calls.length, 1);
    await timers.advance(1);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].at, 3000);
    assert.equal(nodes["demo-status"]._htmlWrites, writesAfterFirstFailure, "waking text is written once, not on every try");

    await timers.advance(3000);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].at, 6000);
    await mounted;
    await timers.flush();
    assert.equal(nodes["demo-personas"].hidden, false);
    assert.equal(documentStub.body.classList.contains("has-demo"), true);
    assert.equal(documentStub.body.classList.contains("demo-status-only"), false);
    assert.match(nodes["demo-people"].innerHTML, /Casey Closer/);
    assert.match(nodes["demo-people"].innerHTML, /SYN-1/);
    assert.equal(nodes["demo-status"].innerHTML, "");
  } finally {
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

test("a 404 from the demo workspace stops retries, keeps the section hidden and leaves the intro", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: false, status: 404, json: async () => ({ message: "not here" }) };
  };
  try {
    const { mountDemoPersonas } = await import("../../frontend/lib/demo-personas.js");
    await mountDemoPersonas({ destination: () => "app.html" });
    await timers.advance(20000);
    assert.equal(calls, 1);
    assert.equal(nodes["demo-personas"].hidden, true);
    assert.equal(documentStub.body.classList.contains("has-demo"), false);
    assert.equal(documentStub.body.classList.contains("demo-status-only"), false);
    assert.equal(nodes["demo-status"].innerHTML, "");
  } finally {
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

test("transient retries stop after about two minutes with one Try again button that resets the budget", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new TypeError("offline"); };
  try {
    const { mountDemoPersonas } = await import("../../frontend/lib/demo-personas.js");
    mountDemoPersonas({ destination: () => "app.html" });
    await timers.advance(120000);
    assert.equal(calls, 41, "initial attempt plus 40 retries at 3s = two minutes");
    assert.match(nodes["demo-status"].innerHTML, /Try again/);
    assert.match(nodes["demo-status"].innerHTML, /<button type="button"[^>]*>Try again<\/button>/);
    assert.equal(nodes["demo-status"].innerHTML.match(/<button/g).length, 1);
    assert.equal(timers.tasks.size, 0);
    const writesAtCutoff = nodes["demo-status"]._htmlWrites;
    await timers.advance(20000);
    assert.equal(calls, 41, "stays stopped after the cutoff");
    assert.equal(nodes["demo-status"]._htmlWrites, writesAtCutoff);

    const retry = nodes["demo-status"]._retryButton;
    retry.dispatch("click", {});
    await timers.flush();
    assert.equal(calls, 42, "Try again performs a fresh attempt immediately");
    assert.match(nodes["demo-status"].innerHTML, /waking up/i);
    assert.ok(nodes["demo-status"]._htmlWrites > writesAtCutoff);
    await timers.advance(3000);
    assert.equal(calls, 43, "a new 3s retry is scheduled after the fresh failure");
  } finally {
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

test("session check retries and a later signed_in:true still redirects to app.html", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const { api, ApiError } = await import("../../frontend/lib/api.js");
  const previousStatus = api.sessionStatus;
  const previousFetch = globalThis.fetch;
  let sessionCalls = 0;
  let workspaceFetches = 0;
  api.sessionStatus = async () => {
    sessionCalls += 1;
    if (sessionCalls === 1) throw new ApiError(0, { code: "WORKSPACE_UNAVAILABLE", message: "down" });
    return { signed_in: true };
  };
  globalThis.fetch = async () => { workspaceFetches += 1; return { ok: false, status: 404, json: async () => ({}) }; };
  try {
    await import(`../../frontend/auth.js?wakeup=session-redirect-${Date.now()}`);
    await timers.flush();
    assert.equal(sessionCalls, 1);
    assert.equal(locationStub.replaced, undefined);
    assert.match(nodes["demo-status"].innerHTML, /waking up/i);
    assert.equal(nodes["demo-status"]._htmlWrites, 1);
    await timers.advance(3000);
    assert.equal(sessionCalls, 2);
    assert.equal(locationStub.replaced, "app.html");
    assert.equal(workspaceFetches, 0);
  } finally {
    api.sessionStatus = previousStatus;
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

test("session check only runs the workspace read after signed_in:false, and ignores non-retryable statuses", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const { api, ApiError } = await import("../../frontend/lib/api.js");
  const previousStatus = api.sessionStatus;
  const previousFetch = globalThis.fetch;
  try {
    let workspaceFetches = 0;
    api.sessionStatus = async () => ({ signed_in: false });
    globalThis.fetch = async () => {
      workspaceFetches += 1;
      return { ok: false, status: 404, json: async () => ({}) };
    };
    await import(`../../frontend/auth.js?wakeup=session-order-${Date.now()}`);
    await timers.flush();
    assert.equal(workspaceFetches, 1);
    assert.equal(nodes["demo-personas"].hidden, true);

    signinPage();
    let calls = 0;
    api.sessionStatus = async () => { calls += 1; throw new ApiError(403, { message: "no" }); };
    await import(`../../frontend/auth.js?wakeup=session-403-${Date.now()}`);
    await timers.flush();
    assert.equal(calls, 1);
    assert.equal(timers.tasks.size, 0);
    assert.equal(nodes["demo-status"].innerHTML, "");
  } finally {
    api.sessionStatus = previousStatus;
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

test("a timed-out session check stops after two minutes with Try again in the status area", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const { api, ApiError } = await import("../../frontend/lib/api.js");
  const previousStatus = api.sessionStatus;
  let calls = 0;
  api.sessionStatus = async () => { calls += 1; throw new ApiError(502, { message: "Request failed (502)" }); };
  try {
    await import(`../../frontend/auth.js?wakeup=session-cutoff-${Date.now()}`);
    await timers.advance(120000);
    assert.equal(calls, 41);
    assert.match(nodes["demo-status"].innerHTML, /<button type="button"[^>]*>Try again<\/button>/);
    assert.equal(timers.tasks.size, 0);
    const retry = nodes["demo-status"]._retryButton;
    retry.dispatch("click", {});
    await timers.flush();
    assert.equal(calls, 42);
    assert.match(nodes["demo-status"].innerHTML, /waking up/i);
  } finally {
    api.sessionStatus = previousStatus;
    timers.restore();
  }
});

// ── Fault 3: layout, reading order, form methods ────────────────────────────

test("the sign-in lead holds both the ordinary intro/route and the demo in DOM order before the forms", async () => {
  const html = await source("signin.html");
  const css = await source("access.css");
  const auth = await source("auth.js");
  assert.match(html, /class="access__lead"/);
  assert.equal((html.match(/class="access__route"/g) || []).length, 1);
  const leadAt = html.indexOf('class="access__lead"');
  const routeAt = html.indexOf('class="access__route"');
  const demoAt = html.indexOf('id="demo-personas"');
  const tabsAt = html.indexOf('class="tabs"');
  const formAt = html.indexOf('id="signin-form"');
  const inviteAt = html.indexOf('id="invite-form"');
  assert.ok(leadAt > 0 && routeAt > leadAt && routeAt < demoAt);
  assert.ok(demoAt < tabsAt && tabsAt < formAt && formAt < inviteAt);
  assert.match(html, /<form id="signin-form"[^>]*\bmethod="post"/);
  assert.match(html, /<form id="invite-form"[^>]*\bmethod="post"/);
  // Both existing submit handlers still prevent the ordinary navigation.
  assert.match(auth, /getElementById\("signin-form"\)\.addEventListener\("submit", async \(event\) => \{\s*event\.preventDefault\(\);/);
  assert.match(auth, /getElementById\("invite-form"\)\.addEventListener\("submit", async \(event\) => \{\s*event\.preventDefault\(\);/);
  // Fixed-height lead with a real intro fallback and compact phone rows.
  assert.match(css, /\.access__lead\s*\{[^}]*min-height\s*:/s);
  assert.match(css, /body\.has-demo\s+\.access__intro/);
  assert.match(css, /body\.demo-status-only\s+\.access__intro/);
  assert.doesNotMatch(css, /\.access__route\s*\{\s*display:\s*none/);
  assert.match(html, /id="demo-status" role="status" aria-live="polite"/);
});

// ── Fault 4: 429 details from /v1/demo/workspace ───────────────────────────

test("a client-scope 429 gives exact wait wording and retries after exactly retry_after_seconds", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return { ok: false, status: 429, json: async () => ({ details: { scope: "client", retry_after_seconds: 45 } }) };
    }
    return { ok: true, status: 200, json: async () => ({ synthetic: true, status: "ready", personas: [], cases: [] }) };
  };
  try {
    const { mountDemoPersonas } = await import("../../frontend/lib/demo-personas.js");
    mountDemoPersonas({ destination: () => "app.html" });
    await timers.flush();
    assert.equal(calls, 1);
    assert.match(nodes["demo-status"].innerHTML, /Too many people on this network have opened the demonstration\. You can try again in 45 seconds\./);
    assert.match(nodes["demo-status"].innerHTML, /href="agent\/"/);
    assert.match(nodes["demo-status"].innerHTML, /Try the public agent meanwhile/);
    await timers.advance(44999);
    assert.equal(calls, 1);
    await timers.advance(1);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

test("a client-scope 429 uses ceiling minutes and is not cut off at two minutes", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return { ok: false, status: 429, json: async () => ({ details: { scope: "client", retry_after_seconds: 150 } }) };
    }
    return { ok: true, status: 200, json: async () => ({ synthetic: true, status: "ready", personas: [], cases: [] }) };
  };
  try {
    const { mountDemoPersonas } = await import("../../frontend/lib/demo-personas.js");
    mountDemoPersonas({ destination: () => "app.html" });
    await timers.flush();
    assert.match(nodes["demo-status"].innerHTML, /You can try again in 3 minutes\./);
    await timers.advance(120000);
    assert.equal(calls, 1, "server-directed wait above two minutes is honored");
    await timers.advance(30000);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

test("scope all, odd values and unreadable 429 bodies fall back to busy wording and 30s", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  const variants = [
    { json: async () => ({ details: { scope: "all", retry_after_seconds: 45 } }) },
    { json: async () => ({}) },
    { json: async () => ({ details: { scope: "client", retry_after_seconds: "60" } }) },
    { json: async () => ({ details: { scope: "client", retry_after_seconds: 0 } }) },
    { json: async () => ({ details: { scope: "client", retry_after_seconds: -5 } }) },
    { json: async () => { throw new SyntaxError("not json"); } },
  ];
  let answer = variants[0];
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return { ok: false, status: 429, json: answer.json };
  };
  try {
    const { mountDemoPersonas } = await import("../../frontend/lib/demo-personas.js");
    for (const variant of variants) {
      answer = variant;
      calls = 0;
      const before = timers.now;
      mountDemoPersonas({ destination: () => "app.html" });
      await timers.flush();
      assert.match(nodes["demo-status"].innerHTML, /The demonstration is busy right now/);
      assert.match(nodes["demo-status"].innerHTML, /every 30 seconds/);
      assert.match(nodes["demo-status"].innerHTML, /href="agent\/"/);
      const due = [...timers.tasks.values()].map((task) => task.at - before);
      assert.deepEqual(due, [30000]);
    }
    await timers.advance(30000);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

// ── Fault 5: /agent/ overview ────────────────────────────────────────────────

function agentPage() {
  resetPage();
  const lists = { cases: makeNode("ul"), caps: makeNode("ul") };
  const status = makeNode("p");
  documentStub._selectors.set("#public-cases", lists.cases);
  documentStub._selectors.set("#public-capabilities", lists.caps);
  documentStub._selectors.set("#assistant-status", status);
  return { lists, status };
}

function listText(list) {
  const nodeText = (node) => {
    const own = node.textContent || "";
    const kids = (node.children || []).map(nodeText).join(" ");
    const button = node.type === "button" || node.tagName === "BUTTON" ? ` <button type="button">${own}</button>` : "";
    return `${own}${button} ${kids}`;
  };
  return list.children.map(nodeText).join(" ");
}

test("agent overview shows plain loading, retries at 2/4/8/15s, then offers Try again without overlap", async () => {
  const { lists } = agentPage();
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  const attemptTimes = [];
  let calls = 0;
  let attempt = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    if (calls % 2 === 1) {
      attempt += 1;
      attemptTimes.push(timers.now);
      if (attempt === 2) {
        return { ok: true, status: 200, json: async () => { throw new SyntaxError("bad json"); } };
      }
      return { ok: false, status: 502, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => ({ items: [] }) };
  };
  try {
    const stamp = Date.now();
    await import(`../../frontend/agent/site.js?wakeup=overview-retry-${stamp}`);
    const view = globalThis.window.AssistantMount;
    assert.ok(view);
    await timers.flush();
    // Initial failed attempt waits 2s showing still-loading plain words.
    assert.match(listText(lists.cases), /Still loading cases…/);
    assert.match(listText(lists.caps), /Still loading tools…/);
    assert.doesNotMatch(listText(lists.cases), /synthetic|server|API/i);

    await timers.advance(2000);
    assert.equal(attemptTimes.at(-1), 2000);
    await timers.advance(4000);
    assert.equal(attemptTimes.at(-1), 6000);
    await timers.advance(8000);
    assert.equal(attemptTimes.at(-1), 14000);
    await timers.advance(15000);
    assert.equal(attemptTimes.at(-1), 29000);
    assert.equal(attempt, 5);
    await timers.flush();
    assert.match(listText(lists.cases), /The case list could not be loaded\./);
    assert.match(listText(lists.caps), /The tool list could not be loaded\./);
    assert.match(listText(lists.cases), /<button type="button">Try again<\/button>/);
    assert.match(listText(lists.caps), /<button type="button">Try again<\/button>/);
    assert.equal(timers.tasks.size, 0);

    // Try again restarts; two quick presses must not overlap.
    const button = lists.cases.children[0].children.find((n) => n.tagName === "BUTTON");
    assert.ok(button);
    const before = attempt;
    button.dispatch("click", {});
    button.dispatch("click", {});
    await timers.flush();
    assert.equal(attempt, before + 1, "one new attempt, no overlap");
    assert.equal(calls, 12, "the second click shares the in-flight run");
  } finally {
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

test("agent overview shows plain loading immediately and plain empty state with no developer words", async () => {
  const { lists } = agentPage();
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  let resolves = [];
  globalThis.fetch = () => new Promise((resolve) => { resolves.push(resolve); });
  try {
    await import(`../../frontend/agent/site.js?wakeup=overview-loading-${Date.now()}`);
    assert.match(listText(lists.cases), /Loading cases…/);
    assert.match(listText(lists.caps), /Loading tools…/);
    for (const resolve of resolves.splice(0)) resolve({ ok: true, status: 200, json: async () => ({ items: [] }) });
    for (let i = 0; i < 10 && resolves.length < 2; i += 1) await timers.flush();
    for (const resolve of resolves.splice(0)) resolve({ ok: true, status: 200, json: async () => ({ items: [] }) });
    await timers.flush();
    assert.match(listText(lists.cases), /No sample cases are available right now\./);
    assert.match(listText(lists.caps), /No tools are available right now\./);
    const all = `${listText(lists.cases)} ${listText(lists.caps)}`;
    assert.doesNotMatch(all, /\b(server|api|synthetic|demo data|endpoint)\b/i);
  } finally {
    globalThis.fetch = previousFetch;
    timers.restore();
  }
});

// ── Fault 6: cookies blocked and entering a person 404 ─────────────────────

test("cookies blocked skips both status and workspace requests and shows the cookie sentence + public agent link", async () => {
  const nodes = signinPage();
  setNavigator(false);
  const timers = timerHarness();
  const { api } = await import("../../frontend/lib/api.js");
  const previousStatus = api.sessionStatus;
  const previousFetch = globalThis.fetch;
  let statusCalls = 0;
  let fetches = 0;
  api.sessionStatus = async () => { statusCalls += 1; return { signed_in: false }; };
  globalThis.fetch = async () => { fetches += 1; throw new Error("must not fetch"); };
  try {
    await import(`../../frontend/auth.js?wakeup=cookies-${Date.now()}`);
    await timers.flush();
    assert.equal(statusCalls, 0);
    assert.equal(fetches, 0);
    assert.match(nodes["demo-status"].innerHTML, /Allow cookies for this site, then reload\./);
    assert.match(nodes["demo-status"].innerHTML, /href="agent\/"/);
    assert.match(nodes["demo-status"].innerHTML, /Try the public agent meanwhile/);
    assert.equal(nodes["demo-personas"].hidden, false);
    assert.equal(documentStub.body.classList.contains("demo-status-only"), true);
    // The ordinary forms remain untouched and usable.
    assert.equal(nodes["signin-form"].hidden, false);
    assert.equal(nodes["invite-form"].hidden, false);

    // A direct mount also refuses to fetch.
    resetPage();
    const direct = signinPage();
    const { mountDemoPersonas } = await import("../../frontend/lib/demo-personas.js");
    await mountDemoPersonas({ destination: () => "app.html" });
    assert.equal(fetches, 0);
    assert.match(direct["demo-status"].innerHTML, /Allow cookies for this site, then reload\./);
  } finally {
    api.sessionStatus = previousStatus;
    globalThis.fetch = previousFetch;
    setNavigator(true);
    timers.restore();
  }
});

test("entering a person after a 404 replaces the server sentence with the cookie sentence and restores buttons", async () => {
  const nodes = signinPage();
  setNavigator(true);
  const timers = timerHarness();
  const previousFetch = globalThis.fetch;
  const previousReplace = locationStub.replace;
  let enteredCalls = 0;
  const button = makeNode("button");
  button.dataset.persona = "closer";
  const go = makeNode("span");
  button._go = go;
  nodes["demo-people"]._buttons = [button];
  globalThis.fetch = async (url, options) => {
    const path = new URL(String(url), locationStub.origin).pathname;
    if (path === "/v1/demo/workspace") {
      return {
        ok: true, status: 200,
        json: async () => ({
          synthetic: true, status: "ready", hosted: true, organization: "Demo",
          cases: [],
          personas: [{ key: "closer", display_name: "Casey Closer", role: "closer", purpose: "Closing specialist" }],
        }),
      };
    }
    if (path === "/v1/showcase/enter") {
      enteredCalls += 1;
      assert.equal(options.method, "POST");
      return { ok: false, status: 404, json: async () => ({ message: "no demonstration visit for this browser" }) };
    }
    throw new Error(`unexpected ${path}`);
  };
  try {
    const { mountDemoPersonas } = await import("../../frontend/lib/demo-personas.js");
    await mountDemoPersonas({ destination: () => "app.html" });
    await timers.flush();
    assert.equal(button.listeners.click?.length || 0, 1);
    button.dispatch("click", {});
    await timers.flush();
    assert.equal(enteredCalls, 1);
    assert.match(nodes["demo-status"].innerHTML, /Allow cookies for this site, then reload\./);
    assert.match(nodes["demo-status"].innerHTML, /href="agent\/"/);
    assert.match(nodes["demo-status"].innerHTML, /Try the public agent meanwhile/);
    assert.doesNotMatch(nodes["demo-status"].innerHTML, /no demonstration visit/);
    assert.equal(button.disabled, false);
    assert.equal(go.textContent, "Enter →");
  } finally {
    globalThis.fetch = previousFetch;
    locationStub.replace = previousReplace;
    timers.restore();
  }
});

test("a live stream asks about an ended session on every retry from the second, never overlapping", async () => {
  const { api } = await import("../../frontend/lib/api.js");
  const { createLiveStream } = await import("../../frontend/shared/ws/live.js");
  const timers = timerHarness();
  const previousStatus = api.sessionStatus;
  const states = [];
  let calls = 0;
  let inflight = 0;
  let maxInflight = 0;
  let release;
  api.sessionStatus = () => {
    calls += 1;
    inflight += 1;
    maxInflight = Math.max(maxInflight, inflight);
    return new Promise((resolve, reject) => {
      release = (value, error) => {
        inflight -= 1;
        if (error) reject(error);
        else resolve(value);
      };
    });
  };
  globalThis.EventSource = class { constructor() { setTimeout(() => this.onerror?.(), 0); } addEventListener() {} close() {} };
  let stream;
  try {
    stream = createLiveStream("a", { cursor: 4, onStatus: ({ state }) => states.push(state) });
    await timers.advance(0);
    await timers.advance(700);
    await timers.advance(0);
    assert.equal(calls, 1, "attempt 2 asks once");
    await timers.advance(40000);
    assert.equal(calls, 1, "later retries wait for the question already in flight");
    assert.equal(maxInflight, 1);
    release(null, new Error("offline"));
    await timers.flush();
    await timers.advance(40000);
    assert.ok(calls >= 2, "a failed question is asked again");
    assert.equal(maxInflight, 1);
    release({ signed_in: true });
    await timers.flush();
    await timers.advance(40000);
    assert.ok(calls >= 3, "a still-signed-in answer is asked again while the stream stays offline");
    release({ signed_in: false });
    await timers.flush();
    assert.equal(states.at(-1), "stopped");
  } finally {
    stream?.stop();
    api.sessionStatus = previousStatus;
    delete globalThis.EventSource;
    timers.restore();
  }
});

test("a gateway error after a write never claims that nothing happened, and Verdict's own 503 keeps its words", async () => {
  const core = await import("../../frontend/shared/ws/core.js");
  const before = globalThis.fetch;
  globalThis.fetch = async () => new Response("<html><h1>502 Bad Gateway</h1></html>", { status: 502, headers: { "Content-Type": "text/html" } });
  try {
    const { api: real } = await import("../../frontend/lib/api.js?gateway");
    const error = await real.createLoan({}).then(() => null, (e) => e);
    assert.equal(error.write, true);
    assert.match(core.errorNotice(error), /may have been saved/);
    const read = await real.portfolio().then(() => null, (e) => e);
    assert.doesNotMatch(core.errorNotice(read), /saved|Nothing was changed/);
  } finally { globalThis.fetch = before; }
  assert.match(core.errorNotice({ status: 503, code: "ASSIST_OFF", message: "Reviews are off." }), /Reviews are off/);
});
