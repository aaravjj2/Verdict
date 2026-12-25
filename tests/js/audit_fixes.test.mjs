// Regression tests for the frontend claims in the code audit of 2026-12-24.
//
// Run: node --test tests/js/

import assert from "node:assert/strict";
import test from "node:test";

globalThis.document = { addEventListener() {}, querySelector: () => null, documentElement: { dataset: {} } };
globalThis.location = { origin: "http://verdict.test", hash: "" };
const { toMinor } = await import("../../frontend/lib/format.js");
const { api } = await import("../../frontend/lib/api.js");
const { errorNotice, loanBundle } = await import("../../frontend/shared/ws/core.js");
const { createLiveStream } = await import("../../frontend/shared/ws/live.js");

/** Run `work` against a server described by path → [status, body]. */
async function served(routes, work) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const { pathname, searchParams } = new URL(url, "http://verdict.test");
    const reply = routes(pathname, searchParams);
    return new Response(JSON.stringify(reply[1]), { status: reply[0], headers: { "Content-Type": "application/json" } });
  };
  try { return await work(); } finally { globalThis.fetch = original; }
}

test("dollar entry is read exactly and never guessed", () => {
  assert.equal(toMinor("1.005"), NaN);
  assert.equal(toMinor("$1,200.34"), 120034);
  assert.equal(toMinor("90071992547409.91"), 9007199254740991);
  assert.equal(toMinor("0.1"), 10);
  assert.equal(toMinor("-5"), -500);
  assert.equal(toMinor(""), 0);
  for (const text of ["12abc", "1e3", "1-2", "abc", "1.2.3", "12,34", "90071992547409.92"]) assert.equal(toMinor(text), NaN, text);
});

const caseRoutes = (failing, status) => (path) => {
  if (path.endsWith(failing)) return [status, { message: "no" }];
  if (path.endsWith("/loans/a")) return [200, { loan_id: "a", latest_evaluation_id: "e" }];
  if (path.includes("/evaluations/")) return [200, { evaluation_id: "e", findings: [] }];
  return [200, { items: [], next_cursor: null }];
};

test("a case that cannot be read completely is an error, not an empty case", async () => {
  for (const part of ["/evaluations/e", "/tasks", "/proposals", "/audit", "/artifacts"]) {
    await assert.rejects(() => served(caseRoutes(part, 503), () => loanBundle("a")), { status: 503 }, part);
  }
});

test("a part this account may not read is still left out quietly", async () => {
  const bundle = await served(caseRoutes("/audit", 403), () => loanBundle("a"));
  assert.deepEqual(bundle.audit, []);
  assert.equal(bundle.evaluation.evaluation_id, "e");
});

test("the audit trail is read to its end", async () => {
  const seen = [];
  const log = await served((path, query) => {
    const cursor = Number(query.get("cursor") || 0);
    seen.push(cursor);
    return [200, cursor === 0
      ? { items: [{ seq: 1 }, { seq: 2 }], actor_names: { p1: "Ann" }, next_cursor: 2 }
      : { items: [{ seq: 3 }], actor_names: { p2: "Bo" }, next_cursor: null }];
  }, () => api.audit("a"));
  assert.deepEqual(seen, [0, 2]);
  assert.deepEqual(log.items.map((event) => event.seq), [1, 2, 3]);
  assert.deepEqual(log.actor_names, { p1: "Ann", p2: "Bo" });
});

test("the live stream sends the session cookie to a separate API origin", () => {
  const opened = [];
  globalThis.EventSource = class { constructor(...args) { opened.push(args); } addEventListener() {} close() {} };
  try { createLiveStream("a", { cursor: 4 }).stop?.(); } finally { delete globalThis.EventSource; }
  assert.equal(opened[0][1]?.withCredentials, true);
});

test("an ended session is said in words, announced to the page, and leads back to the same screen", async () => {
  let announced = 0;
  globalThis.dispatchEvent = (event) => { announced += event.type === "verdict:session-ended"; };
  location.hash = "#/loans/a/correction?x=1";
  try {
    await served(() => [401, { code: "UNAUTHENTICATED", message: "a valid bearer credential is required" }], async () => {
      const error = await api.loan("a").catch((caught) => caught);
      assert.match(error.message, /session ended/);
      assert.match(errorNotice(error), /signin\.html\?expired=1&amp;next=%23%2Floans%2Fa%2Fcorrection%3Fx%3D1"/);
    });
    assert.equal(announced, 1);
  } finally { delete globalThis.dispatchEvent; location.hash = ""; }
});

test("the live stream stops retrying when the session has ended, and only then", async () => {
  for (const signed_in of [false, true]) {
    const states = [];
    globalThis.EventSource = class { constructor() { setTimeout(() => this.onerror?.(), 0); } addEventListener() {} close() {} };
    let stream;
    try {
      await served(() => [200, { signed_in }], async () => {
        stream = createLiveStream("a", { cursor: 4, onStatus: ({ state }) => states.push(state) });
        await new Promise((resolve) => setTimeout(resolve, 900));
      });
      assert.equal(states.at(-1), signed_in ? "offline" : "stopped");
    } finally { stream.stop(); delete globalThis.EventSource; }
  }
});

test("a live stream whose line has gone silent is opened again, from the last event", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const opened = [];
  const states = [];
  globalThis.EventSource = class { constructor(url) { opened.push(url); } addEventListener() {} close() {} };
  try {
    const stream = createLiveStream("a", { cursor: 4, onStatus: ({ state }) => states.push(state) });
    stream.setCursor(9);
    t.mock.timers.tick(30000); // the server's own end, at 25 seconds, comes first on a working line
    assert.equal(opened.length, 1);
    t.mock.timers.tick(3000);
    assert.equal(states.at(-1), "reconnecting");
    t.mock.timers.tick(700);
    assert.equal(opened.length, 2);
    assert.match(opened[1], /cursor=9/);
    stream.stop();
    t.mock.timers.tick(60000);
    assert.equal(opened.length, 2);
  } finally { delete globalThis.EventSource; }
});
