// Overview truncation note tests: when /v1/portfolio, /v1/queue, or /v1/dashboard stops at 500 cases,
// show a short note linking to Loans in both instrument and ledger compositions.
//
// Run: node --test tests/js/overview_limit.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

const view = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
globalThis.document = {
  addEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: (id) => (id === "view" ? view : null),
  documentElement: { dataset: { composition: "instrument" } },
  activeElement: null,
  body: {},
};
globalThis.location = { origin: "http://verdict.test", hash: "#/overview" };
globalThis.window = { scrollTo() {}, addEventListener() {} };

let routes = {};
globalThis.fetch = async (url) => {
  const { pathname } = new URL(url, location.origin);
  const [status, body] = routes[pathname] || [200, { items: [] }];
  return { ok: status < 300, status, text: async () => JSON.stringify(body) };
};

const core = await import("../../frontend/shared/ws/core.js");
const { viewOverview } = await import("../../frontend/shared/ws/screens/overview.js");

const loan = (n = 1) => ({
  loan_id: `l-${n}`,
  external_ref: `SYN-${n}`,
  readiness: "HELD",
  version: 1,
  closing_date: "2026-12-18",
});
const loans = (count) => Array.from({ length: count }, (_, i) => loan(i + 1));

function serve({ dashboard = {}, portfolio = {}, queue = {} } = {}) {
  routes = {
    "/v1/dashboard": [200, { loan_count: 1, held_count: 1, by_readiness: { HELD: 1 }, has_more_loans: false, recent_events: [], ...dashboard }],
    "/v1/portfolio": [200, { items: [loan(1)], has_more_loans: false, next_cursor: null, ...portfolio }],
    "/v1/queue": [200, { items: [], has_more_loans: false, next_cursor: null, ...queue }],
    "/v1/loans/l-1": [200, loan(1)],
  };
  core.store.me = { principal_id: "usr-1", role: "closer", display_name: "Casey", actions: ["loan.read"] };
  core.setRoute("overview");
}

test("instrument shows no cut note when all 500 or fewer cases fit", async () => {
  serve({
    dashboard: { loan_count: 500, has_more_loans: false },
    portfolio: { items: loans(500), has_more_loans: false, next_cursor: null },
    queue: { items: [], has_more_loans: false, next_cursor: null },
  });
  await viewOverview();
  assert.doesNotMatch(view.innerHTML, /Only the first|to see all/);
});

test("instrument shows cut note for 500-case truncation via has_more_loans", async () => {
  serve({
    dashboard: { loan_count: 501, has_more_loans: true },
    portfolio: { items: loans(500), has_more_loans: true, next_cursor: "cursor-500" },
    queue: { items: [], has_more_loans: true, next_cursor: "cursor-500" },
  });
  await viewOverview();
  assert.match(view.innerHTML, /<p class="fine">Only the first 500 cases were read\. Open <a href="#\/loans">Loans<\/a> to see all\.<\/p>/);
});

test("instrument handles next_cursor-only, 1-case grammar, empty page, dashboard-only, and queue-only truncation", async () => {
  serve({
    portfolio: { items: [loan(1)], has_more_loans: false, next_cursor: "more" },
  });
  await viewOverview();
  assert.match(view.innerHTML, /Only the first 1 case was read\. Open <a href="#\/loans">Loans<\/a> to see all\./);

  serve({
    dashboard: { loan_count: 501, has_more_loans: true },
    portfolio: { items: [], has_more_loans: false, next_cursor: null },
  });
  await viewOverview();
  assert.match(view.innerHTML, /Only the first page of cases was read\. Open <a href="#\/loans">Loans<\/a> to see all\./);

  serve({
    portfolio: { items: [loan(1)], has_more_loans: false, next_cursor: null },
    queue: { items: [], has_more_loans: true, next_cursor: "q-more" },
  });
  await viewOverview();
  assert.match(view.innerHTML, /Only the first page of your queue was read\. Open <a href="#\/loans">Loans<\/a> to see all\./);
});

test("ledger shows cut note when truncated and omits it when complete", () => {
  const script = `
    import assert from "node:assert/strict";
    const view = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    globalThis.document = {
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
      getElementById: (id) => (id === "view" ? view : null),
      documentElement: { dataset: { composition: "ledger" } }, activeElement: null, body: {},
    };
    globalThis.location = { origin: "http://verdict.test", hash: "#/overview" };
    globalThis.window = { scrollTo() {}, addEventListener() {} };
    let cut = true;
    globalThis.fetch = async (url) => {
      const p = new URL(url, location.origin).pathname;
      const body = p === "/v1/dashboard" ? { loan_count: cut ? 501 : 1, held_count: 1, by_readiness: { HELD: 1 }, has_more_loans: cut, recent_events: [] }
        : p === "/v1/portfolio" ? { items: [{ loan_id: "l-1", external_ref: "SYN-1", readiness: "HELD", version: 1, closing_date: "2026-12-18" }], has_more_loans: cut, next_cursor: cut ? "c" : null }
        : p === "/v1/queue" ? { items: [], has_more_loans: cut, next_cursor: cut ? "c" : null }
        : { loan_id: "l-1", external_ref: "SYN-1", readiness: "HELD", version: 1, closing_date: "2026-12-18" };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    const core = await import("./frontend/shared/ws/core.js");
    const { viewOverview } = await import("./frontend/shared/ws/screens/overview.js");
    core.store.me = { principal_id: "usr-1", role: "closer", display_name: "Casey", actions: ["loan.read"] };
    core.setRoute("overview");
    await viewOverview();
    assert.match(view.innerHTML, /Only the first 1 case was read\\. Open <a href="#\\/loans">Loans<\\/a> to see all\\./);
    cut = false;
    await viewOverview();
    assert.doesNotMatch(view.innerHTML, /Only the first|to see all/);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
});

test("files ready for outside review and corrections waiting for an approver are told apart", async () => {
  serve({ dashboard: { pending_approvals: [{}] } });
  await viewOverview();
  assert.match(view.innerHTML, /<span>Ready for outside review<\/span><strong>0<\/strong>/);
  assert.match(view.innerHTML, /1 correction waiting for an approver\./);
  serve();
  await viewOverview();
  assert.doesNotMatch(view.innerHTML, /waiting for an approver/);
});
