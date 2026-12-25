// People and access faults from the second audit.
//
// Run: node --test tests/js/people_faults.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const view = { innerHTML: "", querySelector: () => null, querySelectorAll: () => [] };
globalThis.document = { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: (id) => (id === "view" ? view : null),
  documentElement: { dataset: {} }, activeElement: null, body: {} };
globalThis.location = { origin: "http://verdict.test", hash: "#/settings" };
globalThis.window = { scrollTo() {}, addEventListener() {} };
const answers = {};
globalThis.fetch = async (url) => {
  const [status, body] = answers[new URL(url, location.origin).pathname] || [200, { items: [] }];
  return { ok: status < 300, status, text: async () => JSON.stringify(body) };
};

const { nav, store } = await import("../../frontend/shared/ws/core.js");
const signIn = (role, actions, more = {}) => { store.me = { principal_id: "usr-me", role, actions, ...more }; };
const source = (path) => readFile(new URL(`../../frontend/${path}`, import.meta.url), "utf8");

test("Verify Documents is offered only to roles that can create or read a comparison", () => {
  const offered = () => nav().some((item) => item.id === "verify");
  signIn("org_admin", ["organization.manage", "organization.read"]);
  assert.equal(offered(), false);
  for (const role of ["closer", "approver", "auditor"]) { signIn(role, ["loan.read"]); assert.equal(offered(), true, role); }
});

test("step 1 says who creates a case instead of offering it to a reader", async () => {
  const { viewVerify } = await import("../../frontend/shared/ws/screens/verify.js");
  location.hash = "#/verify";
  signIn("auditor", ["loan.read"]);
  await viewVerify("1");
  await new Promise((done) => setImmediate(done));
  assert.match(view.innerHTML, /A closing specialist creates cases/);
  assert.doesNotMatch(view.innerHTML, /Create case<\/button>/);
});

test("an auditor's Tasks screen offers nothing to do", async () => {
  const { viewTasks } = await import("../../frontend/shared/ws/screens/tasks.js");
  signIn("auditor", ["loan.read", "task.read_any"]);
  await viewTasks();
  assert.match(view.innerHTML, /No open requests/);
  assert.match(view.innerHTML, /Open a case to read its record/);
  assert.doesNotMatch(view.innerHTML, /prepare a correction/);
});

test("the only active administrator is not offered what the server refuses", async () => {
  const { viewSettings } = await import("../../frontend/shared/ws/screens/settings.js");
  const admin = { principal_id: "usr-me", subject: "admin", display_name: "A", role: "org_admin", active: true, registered: true };
  signIn("org_admin", ["organization.manage"]);
  answers["/v1/organization/members"] = [200, { items: [admin] }];
  await viewSettings();
  assert.match(view.innerHTML, /<span class="fine mono">admin<\/span>/);
  assert.doesNotMatch(view.innerHTML, /data-active|data-role/);
  assert.match(view.innerHTML, /Only active administrator/);
  answers["/v1/organization/members"] = [200, { items: [admin, { ...admin, principal_id: "usr-2", subject: "second" }] }];
  await viewSettings();
  assert.match(view.innerHTML, /data-active="usr-me"/);
  assert.match(view.innerHTML, /data-role="usr-me"/);
});

test("a counterparty's page says how to come back", async () => {
  const { viewTask } = await import("../../frontend/shared/ws/screens/tasks.js");
  signIn("insurance_peer", ["task.read_assigned"], { peer: true, tenant_id: "org-1", login_subject: "peer-1" });
  answers["/v1/tasks/task-1"] = [200, { task_id: "task-1", kind: "INSURANCE_BINDER", state: "VALIDATED", submissions: [] }];
  await viewTask("task-1");
  assert.match(view.innerHTML, /To come back later[\s\S]*org-1[\s\S]*peer-1/);
  answers["/v1/tasks/task-1"] = [401, { code: "REQUEST_WITHDRAWN", message: "withdrawn" }];
  await viewTask("task-1");
  assert.match(view.innerHTML, /closing team has ended access/);
  assert.doesNotMatch(view.innerHTML, /Sign in again/);
});

test("the wording and the code sheets", async () => {
  assert.match(await source("auth.js"), /This session is no longer valid\. Sign in again to continue\./);
  const settings = await source("shared/ws/screens/settings.js");
  assert.match(settings, /Use letters, numbers and \. _ @ - with no spaces\./);
  assert.match(settings, /keep: true/);
  const investigation = await source("shared/ws/screens/investigation.js");
  assert.match(investigation, /To come back later[\s\S]*result\.tenant_id[\s\S]*keep: true/);
  assert.match(await source("shared/ws/screens/tasks.js"), /REQUEST_WITHDRAWN[\s\S]*withdrew this request/);
});
