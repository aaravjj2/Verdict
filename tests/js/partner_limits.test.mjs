// A partner site or lender that never answers must not hold a page, and a lookalike address is not the AI provider.
// Run: node --test tests/js/partner_limits.test.mjs
import assert from "node:assert/strict";
import test from "node:test";

import { isProviderUrl } from "../../frontend/workspace/js/agent/spec-guard.js";

const silent = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));

for (const site of ["hazard_insurance", "title_escrow"]) {
  test(`${site}: a lender that never answers ends the call and says what is known`, async (t) => {
    const asked = [];
    const inTime = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms) => { asked.push(ms); return inTime(20); });
    const alive = setInterval(() => {}, 5); // the real timer does not keep Node running
    t.after(() => clearInterval(alive));
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
    globalThis.location = new URL("http://127.0.0.1:8082/");
    const { PortalStore } = await import(`../../peers/${site}/js/store.js`);
    const answers = {
      "no answer": async (_url, { signal }) => silent(signal),
      "a stalled body": async (_url, { signal }) => ({ ok: true, status: 200, json: () => silent(signal) }),
    };
    for (const [name, answer] of Object.entries(answers)) {
      t.mock.method(globalThis, "fetch", answer);
      await assert.rejects(PortalStore.call("GET", "/v1/x", undefined, "t"), { code: "TIMEOUT", message: /Try again/ }, name);
      await assert.rejects(PortalStore.call("POST", "/v1/x", {}, "t"), { code: "TIMEOUT", message: /may have received this/ }, name);
    }
    assert.deepEqual(asked, [20_000, 20_000, 20_000, 20_000]);
    let sent;
    t.mock.method(globalThis, "fetch", async (_url, init) => { sent = init; throw new TypeError("Failed to fetch"); });
    await assert.rejects(PortalStore.call("GET", "/v1/x", undefined, "t"), /could not be reached/);
    assert.equal(sent.redirect, "error");
  });
}

test("only the chosen provider's own address is exempt from the redirect guard", () => {
  assert.ok(isProviderUrl("https://api.openai.com/v1/models", "https://api.openai.com/v1"));
  assert.ok(isProviderUrl("https://api.openai.com/v1/models", "https://api.openai.com/v1/"));
  assert.ok(isProviderUrl("https://api.openai.com/models", "https://api.openai.com"));
  for (const [url, base] of [
    ["https://api.openai.com.evil.example/x", "https://api.openai.com"],
    ["https://api.openai.com/v10/models", "https://api.openai.com/v1"],
    ["https://partner.example/x", ""], ["https://partner.example/x", undefined], ["https://partner.example/x", "nonsense"],
  ]) assert.equal(isProviderUrl(url, base), false, `${url} for ${base}`);
});
