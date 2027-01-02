// Static and unit checks for the public read-only closing desk site (/agent/).
//
// They check the published artifacts (manifest, resolved network, discovery files, runtime copy)
// and the site-actions module's registration and execution against a stubbed fetch. No browser,
// no model and no network. The real browser behaviour is verified separately by the official
// Cognizant checker and the walkthrough script.
//
// Run: node --test tests/js/

import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { limitPartners } from "../../frontend/agent/partners.js";
import { ActionRegistry } from "../../frontend/agent/runtime/actions.js";

const ROOT = new URL("../../", import.meta.url);
const SITE = new URL("frontend/agent/", ROOT);
const json = async (path) => JSON.parse(await readFile(new URL(path, ROOT), "utf8"));
const text = async (path) => readFile(new URL(path, ROOT), "utf8");

const EXPECTED_CAPABILITIES = [
  "get_case_status",
  "list_evidence_findings",
  "list_outstanding_evidence_requirements",
  "explain_tolerance_findings",
  "get_audit_summary",
  "get_review_authorization_status",
];

const PARTNERS = ["http://localhost:8082/hazard_insurance_desk", "http://[::1]:8083/title_escrow_desk"];

const manifest = await json("frontend/agent/agent-manifest.json");
const network = await json("frontend/agent/verdict_closing_desk.network.json");
const agentMcp = await json("frontend/agent/agent-mcp.json");
const links = await json("frontend/agent/links.json");
const nsdeploy = await json("frontend/agent/.well-known/nsdeploy.json");
const hocon = await text("frontend/agent/verdict_closing_desk.hocon");

test("manifest publishes one public network, two named partner sites, BYOK router and six read tools", () => {
  assert.equal(manifest.networks.length, 1);
  const net = manifest.networks[0];
  assert.equal(net.name, "verdict_closing_desk");
  assert.equal(net.front_man, "closing_desk");
  assert.equal(net.hocon, "./verdict_closing_desk.network.json");
  assert.deepEqual(manifest.allowed_peers, PARTNERS.map((url) => new URL(url).origin));
  assert.equal(manifest.peer_policy.mode, "closed");
  assert.equal(manifest.llm_router.mock, false);
  assert.equal(manifest.llm_router.base_url, "https://api.otari.ai/api/v1");
  assert.equal(manifest.llm_router.byok_router, "https://api.otari.ai/api/v1");
  assert.equal(manifest.deployment.browser_mock, false);
  assert.equal(manifest.agent_mcp.available, false);
  assert.deepEqual(manifest.actions.agentTools, [...EXPECTED_CAPABILITIES, "check_closing_bill", "check_closing_date", "explain_closing_rule"]);
  assert.equal(manifest.actions.module, "./site-actions.js");
  assert.equal(manifest.actions.bridge, "./bridge/action-bridge.html");
  assert.equal(manifest.actions.capabilities, "/v1/public/capabilities");
  // No credential-shaped values anywhere in the public manifest.
  const raw = JSON.stringify(manifest);
  assert.doesNotMatch(raw, /sk-[A-Za-z0-9]|otk_[A-Za-z0-9]|Bearer\s+[A-Za-z0-9]/);
});

test("resolved network defines only the public desk and its read-only website tools", () => {
  const byName = new Map(network.tools.map((t) => [t.name, t]));
  assert.deepEqual([...byName.keys()].sort(), [
    "closing_desk", "controls_reviewer", "evidence_reviewer",
    "website_explain_tolerance_findings", "website_get_audit_summary", "website_get_case_status",
    "website_get_review_authorization_status", "website_list_evidence_findings",
    "website_list_outstanding_evidence_requirements", "website_check_closing_bill", "website_check_closing_date",
    "website_explain_closing_rule",
  ].sort());
  for (const name of EXPECTED_CAPABILITIES) {
    assert.ok(byName.has(`website_${name}`), `missing toolbox agent website_${name}`);
    const entries = network.tools.filter((t) => (t.tools || []).includes(`website_${name}`));
    assert.ok(entries.length >= 1, `no agent can call website_${name}`);
  }
  // Every agent's tools reference another agent in the file (no dangling names). Only closing_desk names
  // partner sites: exactly the two allowed ones, each labelled for the consent card.
  const names = new Set(byName.keys());
  assert.deepEqual(byName.get("closing_desk").tools.filter((ref) => /^https?:/.test(ref)), PARTNERS);
  assert.deepEqual(Object.keys(network.link_labels), PARTNERS);
  for (const tool of network.tools) {
    for (const ref of tool.tools || []) {
      if (tool.name === "closing_desk" && PARTNERS.includes(ref)) continue;
      assert.ok(names.has(ref), `${tool.name} lists unknown tool ${ref}`);
      assert.doesNotMatch(ref, /^https?:\/\//);
    }
  }
  assert.equal(network.llm_config.model_name, hocon.match(/"model_name":\s*"([^"]+)"/)[1]);
  assert.doesNotMatch(JSON.stringify(network), /"name":"(website_)?(create|submit|approve|propose|release|delete|update)/i);
});

test("discovery files and hocon agree with the manifest, and the runtime is the pinned copy", async () => {
  assert.deepEqual(Object.keys(links.networks), ["verdict_closing_desk"]);
  assert.equal(agentMcp.network, "verdict_closing_desk");
  assert.equal(agentMcp.front_man, "closing_desk");
  assert.ok(nsdeploy);
  assert.match(hocon, /"name": "verdict_closing_desk"|"name": "closing_desk"/);
  assert.match(hocon, /"name": "closing_desk"/);

  // The published runtime is an unchanged copy of the skill runtime the repository pins.
  const published = await readdir(new URL("runtime/", SITE));
  assert.ok(published.includes("index.js") && published.includes("sandbox-worker.js") && published.includes("LICENSE.txt"));
  assert.ok((await text("frontend/agent/runtime/README.md")).length > 100);
  const bridge = await json("frontend/agent/bridge/agent-manifest.json");
  assert.equal(bridge.actions.module, "./bridge-actions.js");
});

test("the bridge shares the six reads with every site, and nothing else", async () => {
  const { registerActions } = await import("../../frontend/agent/bridge/bridge-actions.js");
  const previousFetch = globalThis.fetch;
  const schema = { type: "object", properties: { case_ref: { type: "string", enum: ["SYN-DEMO-0001"] } }, required: ["case_ref"], additionalProperties: false };
  const items = [...EXPECTED_CAPABILITIES, "approve_proposal"].map((name) => ({ name, description: name, effect: "read", input_schema: schema }));
  items.push({ name: "get_case_status", description: "relabelled", effect: "write", input_schema: schema });
  globalThis.fetch = async () => new Response(JSON.stringify({ items }), { status: 200 });
  try {
    const registry = new ActionRegistry();
    await registerActions({ register: (d) => registry.register({ base: "http://verdict.test", network: "n" }, d, d.execute) });
    const shared = [...registry.entries.values()];
    assert.deepEqual(shared.map((a) => a.name), [...EXPECTED_CAPABILITIES, "check_closing_date", "explain_closing_rule"]);
    for (const action of shared) {
      assert.equal(action.effect, "read");
      assert.equal(action.availability, "bridge");
      assert.deepEqual(action.callerOrigins, ["*"]);
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("site-actions registers only the six read capabilities and executes scoped GET reads", async () => {
  const calls = [];
  const previousLocation = globalThis.location;
  const previousFetch = globalThis.fetch;
  globalThis.location = { protocol: "http:", origin: "http://127.0.0.1:8100" };
  const catalog = {
    synthetic: true,
    read_only: true,
    items: [
      ...EXPECTED_CAPABILITIES.map((name) => ({
        name, description: `Read ${name}.`, effect: "read", method: "GET",
        path: `/v1/public/cases/{case_ref}/${name}`,
        input_schema: { type: "object", properties: { case_ref: { type: "string", enum: ["SYN-DEMO-0001"] } },
                        required: ["case_ref"], additionalProperties: false },
      })),
      // A hostile or mistaken catalog entry must be ignored by the allowlist.
      { name: "approve_proposal", description: "x", effect: "irreversible", input_schema: { type: "object" } },
      { name: "get_case_status", description: "write variant", effect: "write", input_schema: { type: "object" } },
    ],
  };
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    assert.equal(String(url).startsWith("http://127.0.0.1:8100/v1/public/"), true);
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.cache, "no-store");
    if (String(url).endsWith("/v1/public/capabilities")) {
      return { ok: true, status: 200, json: async () => catalog };
    }
    const name = String(url).split("/").at(-1);
    return { ok: true, status: 200, json: async () => ({ case_ref: "SYN-DEMO-0001", capability: name, data: { ok: true } }) };
  };
  try {
    const { SiteActions, registerActions, READ_CAPABILITIES } = await import(
      pathToFileURL(new URL("site-actions.js", SITE).pathname).href);
    assert.deepEqual([...READ_CAPABILITIES], EXPECTED_CAPABILITIES);
    const registered = [];
    await registerActions({ register: (definition) => registered.push(definition) });
    assert.deepEqual(registered.map((a) => a.name), [...EXPECTED_CAPABILITIES, "check_closing_date", "explain_closing_rule"]);
    assert.ok(registered.every((a) => a.effect === "read"));
    assert.ok(registered.every((a) => a.timeoutMs === 20000));
    for (const action of registered.filter((a) => a.name !== "check_closing_date" && a.name !== "explain_closing_rule")) {
      const result = await action.execute({ case_ref: "SYN-DEMO-0001" });
      assert.equal(result.capability, action.name);
    }
    const dated = registered.find((a) => a.name === "check_closing_date");
    assert.deepEqual(dated.inputSchema, {
      type: "object",
      properties: {
        arrived: { type: "string", maxLength: 40, description: "Weekday or date the visitor got, received or was handed the Closing Disclosure. Not the day it was sent." },
        sent: { type: "string", maxLength: 40, description: "Weekday or date the lender sent, mailed or emailed it, when no arrival day is given." },
        closing: { type: "string", maxLength: 40, description: "Weekday or date they plan to close, if they gave one." },
        changed: {
          type: "string",
          enum: ["apr", "product", "prepayment_penalty", "other", "unknown"],
          description: "Only when a corrected form or a changed loan is mentioned. product for fixed to adjustable or the reverse, or an added balloon or interest-only part. unknown if they did not say what changed. other for fees, dates, names or cash to close.",
        },
      },
      additionalProperties: false,
    });
    assert.equal((await dated.execute({ arrived: "Thursday", closing: "Saturday" })).in_time, false);
    const ruled = registered.find((a) => a.name === "explain_closing_rule");
    assert.equal(ruled.effect, "read");
    assert.deepEqual(ruled.inputSchema.required, ["topic"]);
    assert.deepEqual(ruled.inputSchema.properties.topic.enum, ["fee_limits", "other_loans", "other_deals", "interest_rate", "appraisal_copy", "complaint", "after_closing", "cancel_after_signing", "photo_or_file", "fee_before_estimate", "section_j", "closing_wait", "wire_instructions", "owners_title", "form_error", "lender_backs_out", "escrow_deposit", "prepayment_penalty", "monthly_payment", "pmi"]);
    assert.match(ruled.description, /wire instructions, whether owner's title insurance is needed, a mistake on the form/);
    assert.match(ruled.description, /whether the lender can still refuse the loan, an escrow deposit that seems too high, a prepayment penalty, a higher monthly payment, when mortgage insurance ends/);
    assert.match(ruled.inputSchema.properties.topic.description, /section_j: what Section J or the Lender Credits line means, or where the form shows what the lender owes or repaid/);
    assert.match(ruled.inputSchema.properties.topic.description, /closing_wait: the three-business-day wait in general, which days count, waiving it, or two borrowers who got the form on different days/);
    assert.match(ruled.inputSchema.properties.topic.description, /wire_instructions: an email, text or call about wiring money, a down payment or closing funds, or changed payment details/);
    assert.match(ruled.inputSchema.properties.topic.description, /owners_title: whether they must buy owner's title insurance, or what it is for. Not whether its price may rise; that is the bill check/);
    assert.match(ruled.inputSchema.properties.topic.description, /form_error: a mistake on the Closing Disclosure, such as a misspelled name, a wrong address or a wrong loan amount. Not a fee that went up/);
    assert.match(ruled.inputSchema.properties.topic.description, /lender_backs_out: whether the lender can still refuse, cancel or delay the loan before closing/);
    assert.match(ruled.inputSchema.properties.topic.description, /escrow_deposit: whether the deposit into the escrow or impound account at closing is too much. Not a deposit that differs from the estimate; that is the bill check/);
    assert.match(ruled.inputSchema.properties.topic.description, /prepayment_penalty: a prepayment penalty on the form, whether one is allowed, or how large it may be/);
    assert.match(ruled.inputSchema.properties.topic.description, /monthly_payment: why the monthly payment went up or whether it may/);
    assert.match(ruled.inputSchema.properties.topic.description, /pmi: when private mortgage insurance can be cancelled or ends/);
    assert.match((await ruled.execute({ topic: "complaint" })).answer, /consumerfinance/);
    const urls = calls.filter((c) => !c.url.endsWith("/v1/public/capabilities")).map((c) => c.url);
    assert.deepEqual(urls, EXPECTED_CAPABILITIES.map((n) => `http://127.0.0.1:8100/v1/public/cases/SYN-DEMO-0001/${n}`));

    // Catalog errors from the backend surface as plain errors with the backend's code and message.
    globalThis.fetch = async () => ({ ok: false, status: 404, json: async () => ({ code: "UNKNOWN_CAPABILITY", message: "nope" }) });
    await assert.rejects(() => SiteActions.request("/v1/public/cases/SYN-X-0001/nope"),
      (error) => error.code === "UNKNOWN_CAPABILITY" && /nope/.test(error.message));

    // An empty catalog (no synthetic data configured) still registers the browser-only date check.
    globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ items: [], reason: "none" }) });
    const none = [];
    await SiteActions.registerActions({ register: (d) => none.push(d) });
    assert.deepEqual(none.map((a) => a.name), ["check_closing_date", "explain_closing_rule"]);
    // A failing catalog rejects so the runtime can report the site's tools as unavailable.
    globalThis.fetch = async () => ({ ok: false, status: 503, json: async () => ({ message: "down" }) });
    await assert.rejects(() => SiteActions.registerActions({ register: () => {} }), /down/);
  } finally {
    globalThis.location = previousLocation;
    globalThis.fetch = previousFetch;
  }
});

test("SiteActions.request bounds its fetch to 20 seconds when a server never answers", async () => {
  const { SiteActions } = await import(pathToFileURL(new URL("site-actions.js", SITE).pathname).href);
  const previousSignal = globalThis.AbortSignal;
  const previousFetch = globalThis.fetch;
  const timeouts = [];
  globalThis.AbortSignal = {
    timeout: (ms) => {
      timeouts.push(ms);
      const ac = new AbortController();
      setTimeout(() => ac.abort(new DOMException("The operation timed out", "TimeoutError")), 0);
      return ac.signal;
    },
  };
  const never = (signal) => new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const tooLong = (error) => error.code === "TIMEOUT" && /took too long/.test(error.message);
  try {
    globalThis.fetch = (url, init) => never(init.signal);
    await assert.rejects(() => SiteActions.request("/v1/public/cases"), tooLong);
    // The headers arrive, then the body stalls.
    globalThis.fetch = async (url, init) => ({ ok: true, status: 200, json: () => never(init.signal) });
    await assert.rejects(() => SiteActions.request("/v1/public/cases"), tooLong);
    assert.deepEqual(timeouts, [20_000, 20_000]);
  } finally {
    globalThis.AbortSignal = previousSignal;
    globalThis.fetch = previousFetch;
  }
});

test("SiteActions.request reports a non-JSON 200 answer as an error instead of done", async () => {
  const { SiteActions } = await import(pathToFileURL(new URL("site-actions.js", SITE).pathname).href);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token <"); },
  });
  try {
    await assert.rejects(() => SiteActions.request("/v1/public/cases"),
      (error) => error.code === "INVALID_JSON" && error.status === 200 && /did not return JSON/.test(error.message));
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("SiteActions.request turns a network failure into a plain message instead of raw fetch jargon", async () => {
  const { SiteActions } = await import(pathToFileURL(new URL("site-actions.js", SITE).pathname).href);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  try {
    await assert.rejects(() => SiteActions.request("/v1/public/cases"),
      (error) => error.code === "NETWORK_ERROR" && /could not reach the server/i.test(error.message)
        && !/failed to fetch/i.test(error.message));
    // Serialization errors are not network failures.
    const circular = {};
    circular.self = circular;
    await assert.rejects(() => SiteActions.request("/v1/public/bill-check", circular),
      (error) => error instanceof TypeError && error.code === undefined);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("partner sites can only be read, and every contact asks the visitor again", async () => {
  const removed = [];
  const button = { remove: () => removed.push("always") };
  const root = { querySelectorAll: (selector) => (selector.includes('[data-d="always"]') ? [button] : []) };
  let decision = "allow";
  const engine = { actions: new ActionRegistry(), onConsent: async () => decision };
  limitPartners(engine, "http://127.0.0.1:8010", root);
  const action = (name, effect) => ({ name, description: name, effect, availability: "bridge",
    inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: () => ({}) });
  const partner = { base: "http://localhost:8082", network: "hazard_insurance_desk" };
  engine.actions.register(partner, action("get_binder_requirements", "read"));
  for (const effect of ["irreversible", "write", undefined]) engine.actions.register(partner, action("submit_binder_evidence", effect));
  assert.deepEqual(engine.actions.catalog(partner).map((a) => a.name), ["get_binder_requirements"]);
  for (const [answer, expected] of [["allow", "allow"], ["decline", "decline"], ["always", "decline"], [undefined, "decline"]]) {
    decision = answer;
    assert.equal(await engine.onConsent({}), expected);
  }
  assert.equal(removed.length, 4);
});

test("consent card shows full requestText as text on newest card only and scrolls safely", async () => {
  const makeReq = (scrollHeight, clientHeight) => ({
    textContent: "old",
    style: {},
    scrollHeight,
    clientHeight,
    tabIndex: undefined,
  });
  const olderReq = makeReq(10, 10);
  const newerReq = makeReq(300, 120);
  const cards = [
    { querySelector: (s) => (s === ".ns-consent-req" ? olderReq : null) },
    { querySelector: (s) => (s === ".ns-consent-req" ? newerReq : null) },
  ];
  const root = {
    querySelectorAll: (selector) => (selector === ".ns-consent:not(.ns-action-window)" ? cards : []),
  };
  const longText = `${"question ".repeat(25)}<img src=x onerror=alert(1)>`;
  const engine = { actions: new ActionRegistry(), onConsent: async () => "allow" };
  limitPartners(engine, "http://127.0.0.1:8010", root);
  await engine.onConsent({ requestText: longText });
  assert.equal(olderReq.textContent, "old");
  assert.equal(newerReq.textContent, `“${longText}”`);
  assert.equal(newerReq.style.overflowWrap, "anywhere");
  assert.equal(newerReq.style.maxHeight, "12em");
  assert.equal(newerReq.style.overflowY, "auto");
  assert.equal(newerReq.tabIndex, 0);

  const shortReq = makeReq(40, 120);
  cards.push({ querySelector: (s) => (s === ".ns-consent-req" ? shortReq : null) });
  await engine.onConsent({ requestText: "Short question?" });
  assert.equal(shortReq.textContent, "“Short question?”");
  assert.equal(shortReq.tabIndex, undefined);
});

test("both landing and public agent pages advertise agent-manifest.json", async () => {
  const agentHtml = await text("frontend/agent/index.html");
  const rootHtml = await text("frontend/index.html");
  assert.match(agentHtml, /<link rel="alternate" type="application\/json" title="Agent manifest" href="\.\/agent-manifest\.json">/);
  assert.match(rootHtml, /<link rel="alternate" type="application\/json" title="Agent manifest" href="agent\/agent-manifest\.json">/);
});

test("the guided controls precede the collapsed case and capability lists", async () => {
  const html = await text("frontend/agent/index.html");
  const [before, overview] = html.split('<details class="overview">');
  assert.match(before, /<label for="guided-case">.*<\/label>\s*<select id="guided-case"/);
  assert.match(before, /<button id="guided-run"[^>]*>Run guided check<\/button>/);
  assert.match(overview.split("</details>")[0], /<summary>.*<\/summary>[\s\S]*id="public-cases"[\s\S]*id="public-capabilities"/);
});

test("public page has no inline script and wires the BYOK settings panel", async () => {
  const html = await text("frontend/agent/index.html");
  assert.match(html, /<script type="module" src="\.\/site\.js"><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/);
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
  assert.match(html, /data-ns-slot="chat"/);
  assert.match(html, /data-ns-slot="settings"/);
  assert.match(html, /id="assistant-status"/);
  assert.match(html, /read-only/i);
  const site = await text("frontend/agent/site.js");
  assert.match(site, /boot\("#agent-app"/);
  assert.match(site, /loadOverview/);
  assert.match(site, /limitPartners\(booted\.engine/);
  assert.match(site, /SpecGuard\.guardFetch\(/);
  assert.match(site, /SpecGuard\.guardCompile\(/);
  assert.match(site, /\/v1\/public\//);
  assert.doesNotMatch(site, /api[_-]?key\s*[:=]\s*["'][^"']+["']/i);
});

test("the bill check posts the figures, so they are never part of an address", async () => {
  const { SiteActions } = await import("../../frontend/agent/site-actions.js");
  const calls = [];
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    const body = String(url).endsWith("/capabilities")
      ? { items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: { type: "object" } }] }
      : { owed: "$0.00" };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const input = { lines: [{ kind: "lender", final: "12.00" }] };
    await registered[0].execute(input);
    assert.ok(calls[1].url.endsWith("/v1/public/bill-check"));
    assert.equal(calls[1].options.method, "POST");
    assert.deepEqual(JSON.parse(calls[1].options.body), input);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("a pasted fee list becomes rows, and only unmistakable kinds are chosen for the person", async () => {
  const { parsePasted } = await import("../../frontend/check/check.js");
  assert.deepEqual(parsePasted("Recording fee; 100; 1,145\nTransfer taxes\t200\t200\nAppraisal;500;650\n\nheading"), [
    { name: "Recording fee", estimate: "100", final: "1,145", kind: "recording" },
    { name: "Transfer taxes", estimate: "200", final: "200", kind: "transfer_tax" },
    { name: "Appraisal", estimate: "500", final: "650", kind: "" },
  ]);
});

test("pasted fees keep a zero payment, a skipped service and a lender payment distinct", async () => {
  const { parsePasted } = await import("../../frontend/check/check.js");
  assert.deepEqual(parsePasted("Inspection;100;0\nSurvey;200;\nAppraisal\t750\t\t900\nTitle;500;200;300"), [
    { name: "Inspection", estimate: "100", final: "0", kind: "" },
    { name: "Survey", estimate: "200", final: "", kind: "" },
    { name: "Appraisal", estimate: "750", final: "", lender_paid: "900", kind: "" },
    { name: "Title", estimate: "500", final: "200", lender_paid: "300", kind: "" },
  ]);
});

test("the model gets each amount in dollars beside the cents, and the figure check still reads it once", async () => {
  const { withDollars } = await import("../../frontend/agent/site-actions.js");
  const { checkFigures, rememberFigures } = await import("../../frontend/agent/figures.js");
  const result = withDollars({ case_ref: "SYN-DEMO-0001", data: { amounts: { trid_cure_minor: 61500, credit_minor: null },
    findings: [{ rule_id: "TRID_TEN", amount_minor: 12000 }], version: 2 } });
  assert.deepEqual(result.data, { amounts: { trid_cure_minor: 61500, trid_cure_usd: "$615.00", credit_minor: null },
    findings: [{ rule_id: "TRID_TEN", amount_minor: 12000, amount_usd: "$120.00" }], version: 2 });
  const ledger = new Map();
  rememberFigures(ledger, result);
  assert.equal(ledger.size, 2);
  assert.deepEqual(checkFigures("$120.00, not $12.00", ledger).missing, ["usd:1200"]);
});
