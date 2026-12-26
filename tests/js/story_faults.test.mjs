// The demo story: a finding opens its own field, people are named, and a sample question survives.
// Run: node --test tests/js/

import assert from "node:assert/strict";
import test from "node:test";

import { offerExamples, DRAFT_KEY } from "../../frontend/agent/examples.js";

globalThis.document = { addEventListener() {}, querySelector: () => null, documentElement: { dataset: {} } };
globalThis.location = new URL("https://verdict.test/app.html");
const { actorName, store } = await import("../../frontend/shared/ws/core.js");
const { citedField } = await import("../../frontend/shared/ws/evidence-inspector.js");
const { examine } = await import("../../frontend/shared/ws/screens/investigation-exam.js");

const field = (pointer, value) => ({ field_id: pointer, normalized_value: value, source_region: { json_pointer: pointer } });

test("a finding's reference leads to the field it cites", () => {
  const fields = [
    field("/closing_disclosure/fees/0/fee_key", "origination_fee"),
    field("/closing_disclosure/fees/0/amount_minor", 350000),
    field("/closing_disclosure/fees/1/fee_key", "processing_fee"),
    field("/closing_disclosure/fees/1/amount_minor", 49500),
    field("/closing_disclosure/disclosed/apr_pct", "7.1163"),
  ];
  assert.equal(citedField(fields, "cd.fees.processing_fee").normalized_value, 49500);
  assert.equal(citedField(fields, "cd.disclosed.apr_pct").normalized_value, "7.1163");
  for (const ref of ["le.fees.processing_fee", "cd.fees.absent", "loan.payment_minor", "", undefined]) {
    assert.equal(citedField(fields, ref), null, String(ref));
  }
});

test("a proposer the server names is shown by name", () => {
  store.me = { principal_id: "usr-me", role: "approver" };
  const names = { "usr-c": "Casey Closer" };
  assert.equal(actorName("principal:usr-c", "Another account", names), "Casey Closer");
  assert.equal(actorName("principal:usr-x", "Another account", names), "Another account");
  assert.equal(actorName("principal:usr-me", "Another account", names), "You");
  assert.equal(actorName("agent:a:run_1", "", names), "An agent");
  assert.equal(actorName(undefined, "Server", names), "Server");
});

const finding = {
  finding_id: "f", rule_id: "TRID_TEN", status: "FAIL", blocking: true, evidence_refs: [],
  intermediates: { actual_total_minor: 298000, baseline_total_minor: 260000, cap_minor_unrounded: "286000.00", excess_minor: 12000, tolerance: "0.10" },
};
const examined = (loan) => examine({
  loan: { loan_id: "l", version: 2, snapshot: {}, ...loan }, evaluation: {}, findings: [finding], tasks: [], proposals: [], artifacts: [],
}, "f", { pending: false, actionable: false });

test("an approver with nothing pending is told so, and who acts next", () => {
  store.me = { principal_id: "usr-me", role: "approver" };
  const waiting = examined({ workflow: { next_action_for_role: "PROPOSE_CORRECTION", responsible_role: "closer" } });
  assert.match(waiting, /Nothing is waiting for your decision\. Next: .+ \(Closing specialist\)\./);
  assert.doesNotMatch(waiting, /version and hash|server value/);
  const pending = examine({
    loan: { loan_id: "l", version: 2, snapshot: {}, workflow: {} }, evaluation: {}, findings: [finding], tasks: [], proposals: [], artifacts: [],
  }, "f", { pending: true, actionable: true, decide: true });
  assert.match(pending, /waiting for your decision/);
  assert.doesNotMatch(pending, /You may propose/);
  const done = examined({ readiness: "READY_FOR_EXTERNAL_REVIEW", workflow: { responsible_role: "none" } });
  assert.match(done, /Nothing more is needed here/);
});

function desk({ search = "", kept = null, typed = "", freeHidden = false }) {
  const el = (extra = {}) => Object.assign(new EventTarget(), {
    textContent: "", hidden: false, dataset: {}, children: [], value: "",
    append(...kids) { this.children.push(...kids); }, click() { this.dispatchEvent(new Event("click")); }, ...extra,
  });
  const went = [];
  const freeButton = el({ focus: () => went.push("focus") });
  const nodes = {
    "#examples": el(), "#examples-note": el(), "#ns-input": el({ value: typed }), "#example-buttons": el(), "#ns-send": el(), "#ns-msgs": el(),
    "#free-chat": el({ hidden: freeHidden, querySelector: () => freeButton, scrollIntoView: () => went.push("scroll") }),
  };
  let sent = 0;
  nodes["#ns-send"].addEventListener("click", () => { sent += 1; });
  const items = new Map(kept === null ? [] : [[DRAFT_KEY, kept]]);
  globalThis.sessionStorage = { getItem: (k) => items.get(k) ?? null, removeItem: (k) => items.delete(k) };
  globalThis.document = { querySelector: (s) => nodes[s] || null, createElement: () => el() };
  globalThis.MutationObserver = class { observe() {} };
  globalThis.location = new URL(`https://verdict.test/agent/${search}#assistant`);
  globalThis.history = { state: null, replaceState: (state, title, url) => { globalThis.location = new URL(url); } };
  const sample = "Why is SYN-DEMO-0001 on hold, and what does the lender owe the buyer?";
  offerExamples({ top: { manifest: { networks: [{ sample_queries: ["Other?", sample] }] } } }, () => true);
  return { nodes, sample, went, items, sent: () => sent };
}

test("the link from the main page leaves the question ready and unsent, with a way to the free chat", () => {
  const page = desk({ search: "?ask=held" });
  assert.equal(page.nodes["#ns-input"].value, page.sample);
  assert.equal(page.sent(), 0);
  assert.equal(globalThis.location.search, "");
  assert.match(page.nodes["#examples-note"].textContent, /first choose the free chat/i);
  const go = page.nodes["#examples-note"].children[0];
  assert.equal(go.textContent, "Go to Chat free, no key");
  go.click();
  assert.deepEqual(page.went, ["scroll", "focus"]);
});

test("a kept question comes back once, and typed text is never replaced", () => {
  const page = desk({ search: "?ask=held", kept: "my own words" });
  assert.equal(page.nodes["#ns-input"].value, "my own words");
  assert.equal(page.items.size, 0);
  assert.equal(desk({ search: "?ask=held", kept: "kept", typed: "typed" }).nodes["#ns-input"].value, "typed");
  assert.equal(desk({ search: "?ask=anything-else" }).nodes["#ns-input"].value, "");
});
