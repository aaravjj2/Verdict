import assert from "node:assert/strict";
import test from "node:test";

test("a bill from the check page reaches the check as sly_data, and only findings reach the model", async (t) => {
  const bill = { lines: [{ name: "Zebra fee", kind: "lender", estimate: "", final: "1,234.56" }], closing_date: "2026-12-18" };
  const stored = new Map([["verdict.private-bill", JSON.stringify(bill)]]);
  globalThis.sessionStorage = { getItem: (k) => stored.get(k) ?? null, removeItem: (k) => stored.delete(k) };
  const posted = [];
  const answer = {
    owed: "$1,234.56", owed_minor: 123456, refund_deadline: "2027-02-16", letter: "Zebra fee 1,234.56",
    reasons: ["Zebra fee went from $0.00 to $1,234.56"], lender_credit_shortfall_minor: 0, ten_percent_group: null,
    no_increase_allowed: [{ name: "Zebra fee", estimate: "$0.00", final: "$1,234.56", over: "$1,234.56", over_minor: 123456 }],
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (String(url).endsWith("/capabilities")) {
      return Response.json({ items: [{ name: "check_closing_bill", description: "Check.", method: "POST", effect: "read", input_schema: { type: "object", required: ["lines"], properties: { lines: { type: "array" } } } }] });
    }
    posted.push(JSON.parse(init.body));
    return Response.json(answer);
  });
  t.after(() => { delete globalThis.sessionStorage; });
  const { SiteActions } = await import("../../frontend/agent/site-actions.js");
  const registered = [];
  await SiteActions.registerActions({ register: (d) => registered.push(d) });
  const action = registered.find((d) => d.name === "check_closing_bill");
  const dated = registered.find((d) => d.name === "check_closing_date");
  const ruled = registered.find((d) => d.name === "explain_closing_rule");
  assert.equal(stored.size, 1, "kept for the reload the free chat does");
  assert.deepEqual(action.inputSchema, { type: "object", properties: {}, additionalProperties: false });
  assert.deepEqual(action.slyData, { reads: ["private_bill"] });
  assert.equal(dated.effect, "read");
  assert.equal(ruled.effect, "read");
  assert.equal(dated.inputSchema.required, undefined);
  assert.ok(dated.inputSchema.properties.sent);
  assert.ok(dated.inputSchema.properties.changed);
  assert.equal((await dated.execute({ arrived: "Thursday", closing: "Saturday" })).answer.startsWith("No."), true);
  const told = await action.execute({}, { slyData: { private_bill: bill } });
  assert.deepEqual(posted, [bill]);
  assert.match(told.note, /already counts every broken limit/);
  assert.match(told.who_pays, /lender owes this money back to the visitor/);
  assert.deepEqual(told.broken_limits, [{ limit: "fees that may not increase", over: "$1,234.56" }]);
  assert.doesNotMatch(JSON.stringify(told), /Zebra|2026-12-18|2027-02-16|letter":/);
  Object.assign(answer, { could_be_rounding: true, refund_deadline_passed: true });
  const small = await action.execute({}, { slyData: { private_bill: bill } });
  assert.match(small.who_pays, /small enough to be rounding/);
  assert.doesNotMatch(small.who_pays, /owes this money back/);
  assert.match(small.deadline, /have ended/);
  await assert.rejects(() => action.execute({}, { slyData: {} }), /no longer held/);
});
