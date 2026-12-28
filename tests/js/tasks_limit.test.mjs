// Tasks screen truncation note when portfolio or queue hits the 500-case limit.
//
// Run: node --test tests/js/tasks_limit.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";

const view = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
globalThis.document = {
  addEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: (id) => (id === "view" ? view : null),
  documentElement: { dataset: {} },
  activeElement: null,
  body: {},
};
globalThis.location = { origin: "http://verdict.test", hash: "#/tasks" };
globalThis.window = { scrollTo() {}, addEventListener() {} };

let answer = () => [200, { items: [] }];
globalThis.fetch = async (url) => {
  const u = new URL(url, location.origin);
  const [status, body] = answer(u.pathname, u.searchParams);
  return { ok: status < 300, status, text: async () => JSON.stringify(body), json: async () => body };
};

const core = await import("../../frontend/shared/ws/core.js");
const { viewTasks } = await import("../../frontend/shared/ws/screens/tasks.js");
core.store.me = { principal_id: "usr-closer", role: "closer", actions: ["loan.read", "task.read_any"] };
core.setRoute("tasks");

const makeLoan = (i) => ({ loan_id: `loan-${i}`, external_ref: `SYN-${i}`, readiness: "HELD", open_task_count: 0, version: 1 });

test("shows no cut note when portfolio and queue are complete (including exactly 500 cases)", async () => {
  const loans500 = Array.from({ length: 500 }, (_, i) => makeLoan(i));
  answer = (path) => {
    if (path === "/v1/portfolio") return [200, { items: loans500, has_more_loans: false, next_cursor: null }];
    if (path === "/v1/queue") return [200, { items: [], has_more_loans: false, next_cursor: null }];
    return [200, { items: [] }];
  };
  await viewTasks();
  assert.doesNotMatch(view.innerHTML, /Only the first/);
});

test("shows a short note when portfolio has_more_loans is true at 500 cases", async () => {
  const loans500 = Array.from({ length: 500 }, (_, i) => makeLoan(i));
  answer = (path) => {
    if (path === "/v1/portfolio") return [200, { items: loans500, has_more_loans: true, next_cursor: "cur-500" }];
    if (path === "/v1/queue") return [200, { items: [], has_more_loans: false, next_cursor: null }];
    return [200, { items: [] }];
  };
  await viewTasks();
  assert.match(view.innerHTML, /<p class="fine">Only the first 500 cases were read\. Open <a href="#\/loans">Loans<\/a> to see all\.<\/p>/);
});

test("shows singular note when portfolio next_cursor is set with 1 loaded case", async () => {
  answer = (path) => {
    if (path === "/v1/portfolio") return [200, { items: [makeLoan(1)], next_cursor: "more" }];
    if (path === "/v1/queue") return [200, { items: [] }];
    return [200, { items: [] }];
  };
  await viewTasks();
  assert.match(view.innerHTML, /Only the first 1 case was read\. Open <a href="#\/loans">Loans<\/a> to see all\./);
});

test("shows page note when portfolio is cut with 0 loaded cases", async () => {
  answer = (path) => {
    if (path === "/v1/portfolio") return [200, { items: [], has_more_loans: true, next_cursor: "more" }];
    if (path === "/v1/queue") return [200, { items: [], has_more_loans: false, next_cursor: null }];
    return [200, { items: [] }];
  };
  await viewTasks();
  assert.match(view.innerHTML, /Only the first page of cases was read\. Open <a href="#\/loans">Loans<\/a> to see all\./);
});

test("shows queue note when only queue is cut", async () => {
  answer = (path) => {
    if (path === "/v1/portfolio") return [200, { items: [makeLoan(1)], has_more_loans: false, next_cursor: null }];
    if (path === "/v1/queue") return [200, { items: [], has_more_loans: true, next_cursor: "q-more" }];
    return [200, { items: [] }];
  };
  await viewTasks();
  assert.match(view.innerHTML, /Only the first page of your queue was read\. Open <a href="#\/loans">Loans<\/a> to see all\./);
});

test("ledger composition also shows the cut note", () => {
  const script = `
    import assert from "node:assert/strict";
    const view = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
    globalThis.document = {
      addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
      getElementById: (id) => (id === "view" ? view : null),
      documentElement: { dataset: { composition: "ledger" } }, activeElement: null, body: {},
    };
    globalThis.location = { origin: "http://verdict.test", hash: "#/tasks" };
    globalThis.window = { scrollTo() {}, addEventListener() {} };
    globalThis.fetch = async (url) => {
      const p = new URL(url, location.origin).pathname;
      const body = p === "/v1/portfolio"
        ? { items: [{ loan_id: "l1", external_ref: "SYN-1", readiness: "HELD", open_task_count: 0, version: 1 }], has_more_loans: true, next_cursor: "c1" }
        : { items: [], has_more_loans: false, next_cursor: null };
      return { ok: true, status: 200, text: async () => JSON.stringify(body), json: async () => body };
    };
    const core = await import("./frontend/shared/ws/core.js");
    const { viewTasks } = await import("./frontend/shared/ws/screens/tasks.js");
    core.store.me = { principal_id: "usr-closer", role: "closer", actions: ["loan.read", "task.read_any"] };
    core.setRoute("tasks");
    await viewTasks();
    assert.match(view.innerHTML, /tasks--l/);
    assert.match(view.innerHTML, /<p class="fine">Only the first 1 case was read\\. Open <a href="#\\/loans">Loans<\\/a> to see all\\.<\\/p>/);
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
});
