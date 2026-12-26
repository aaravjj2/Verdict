// Stalled and lost requests, and amounts above the server's limit.
//
// Run: node --test tests/js/screens4_faults.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

globalThis.document = { addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
  createElement: () => ({}), documentElement: { dataset: {} } };
globalThis.location = { origin: "http://verdict.test", hash: "#/loans" };
let network;
globalThis.fetch = (url, options) => network(url, options);
const hang = (url, { signal }) => new Promise((_, reject) => {
  if (signal?.aborted) return reject(new Error("aborted"));
  signal?.addEventListener("abort", () => reject(new Error("aborted")));
});
const ok = () => Promise.resolve({ ok: true, status: 200, text: async () => "{}" });
const { api, openScreenReads, leaveScreenReads, apartFromScreen } = await import("../../frontend/lib/api.js");
const core = await import("../../frontend/shared/ws/core.js");
const tick = () => new Promise((done) => setImmediate(done));
const watch = (promise) => {
  const seen = { state: "pending" };
  promise.then(() => { seen.state = "answered"; }, (error) => { seen.state = "failed"; seen.error = error; });
  return seen;
};

test("leaving an opening screen drops its reads for good, and nothing else", async () => {
  const signals = [];
  network = (url, options) => { signals.push(options.signal); return hang(url, options); };
  const reads = openScreenReads();
  const screen = watch(api.portfolio({}));
  const guide = watch(apartFromScreen(() => api.loan("l1")));
  const session = watch(api.sessionStatus());
  const write = watch(api.createLoan({}));
  leaveScreenReads();
  await reads.left;
  const next = watch(api.loan("l2")); // the old code asking for more
  await tick();
  assert.deepEqual([screen.state, guide.state, session.state, write.state, next.state], Array(5).fill("pending"));
  assert.deepEqual(signals.map((signal) => signal?.aborted), [true, false, false, undefined, true]);
  reads.end();
});

test("a read gives up after 30 seconds in plain words; a write is not cut off", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  network = hang;
  const read = watch(api.loan("l1"));
  const write = watch(api.createLoan({}));
  t.mock.timers.tick(30_000);
  await tick();
  assert.equal(read.error?.code, "READ_TIMEOUT");
  assert.match(core.errorNotice(read.error, { retry: "Try again" }), /did not answer within 30 seconds[\s\S]*Try again<\/button>/);
  assert.equal(write.state, "pending");
});

test("a lost answer to a write does not claim that nothing was saved", async () => {
  network = () => Promise.reject(new TypeError("reset"));
  const say = async (call) => core.errorNotice(await call.catch((error) => error));
  assert.match(await say(api.createLoan({})), /It may have been saved\. Check before you try again\./);
  for (const read of [api.loan("l1"), api.scenario("l1", {})]) assert.doesNotMatch(await say(read), /saved/);
  network = () => Promise.resolve({ ok: true, status: 201, text: () => Promise.reject(new TypeError("cut")) });
  assert.match(await say(api.decide("p1", {})), /may have been saved/);
  network = ok;
});

test("every amount above the server's limit is refused in plain words", async () => {
  const { moneyProblem } = await import("../../frontend/shared/ws/screens/newloan.js");
  assert.equal(moneyProblem("9,999,999,999.99", "Enter it."), "");
  assert.equal(moneyProblem("10000000000.00", "Enter it."), "Enter $9,999,999,999.99 or less.");
  assert.equal(moneyProblem("", "Enter it."), "Enter it.");
  assert.equal(moneyProblem("0", "Enter it.", true), "");
  assert.equal(moneyProblem("-1", "Enter it.", true), "Enter it.");
});

test("New loan takes a zero rate and refuses what the server would", async () => {
  const { validRate } = await import("../../frontend/shared/ws/screens/newloan.js");
  for (const good of ["0", "0.000", "6.875", "30", "12.5"]) assert.equal(validRate(good), true, good);
  for (const bad of ["", "-1", "abc", "1e1", "0x10", "Infinity", "30.001", "100", "6,5", " "]) assert.equal(validRate(bad), false, bad);
});
