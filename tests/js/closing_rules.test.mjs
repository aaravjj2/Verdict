// Browser-only closing-rule answers. Run: node --test tests/js/closing_rules.test.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { explainClosingRule, TOPICS } from "../../frontend/agent/closing-rules.js";
import { SiteActions } from "../../frontend/agent/site-actions.js";

const KEY_FACTS = {
  fee_limits: [
    /may not rise/,
    /lender's, broker's and affiliates' fees/,
    /transfer taxes/,
    /appraisal, the credit report and upfront mortgage insurance/,
    /may rise 10% together/,
    /recording fees/,
    /lender's list/,
    /no limit/,
    /homeowner's insurance, property tax, prepaid interest, escrow deposits, optional services/,
    /revised Loan Estimate/,
    /changed circumstance/,
    /3 business days/,
    /ask what changed, when, and for a copy/,
  ],
  interest_rate: [
    /interest rate is not a fee/,
    /no fee limit/,
    /locked/,
    /ask the lender for the lock agreement/,
    /APR became inaccurate/,
    /three business days/,
  ],
  appraisal_copy: [
    /copy of every appraisal/,
    /refinance included/,
    /three business days before closing/,
    /not charge for the copy/,
    /12 CFR 1002\.14/,
    /Ask the lender in writing/,
  ],
  complaint: [
    /Consumer Financial Protection Bureau/,
    /consumerfinance\.gov\/complaint/,
    /state attorney general or banking regulator/,
    /Ask the lender in writing too, and keep a copy/,
  ],
  after_closing: [
    /It is not too late to ask/,
    /12 CFR 1026\.19\(f\)\(2\)\(v\)/,
    /60 days after closing/,
    /ask the lender in writing/,
    /consumerfinance\.gov\/complaint/,
    /as short as one year/,
    /ask a lawyer soon/,
  ],
};

test("each topic returns its key facts", () => {
  assert.deepEqual([...TOPICS], ["fee_limits", "interest_rate", "appraisal_copy", "complaint", "after_closing"]);
  assert.equal(explainClosingRule({ topic: "after_closing" }).answer,
    "It is not too late to ask. Under 12 CFR 1026.19(f)(2)(v) a lender that went over a limit can put it right by refunding the extra and sending a corrected Closing Disclosure within 60 days after closing. After that, you can still ask the lender in writing and complain to the Consumer Financial Protection Bureau at consumerfinance.gov/complaint. Time limits for a legal claim can be as short as one year, so ask a lawyer soon if the amount matters to you.");
  for (const topic of TOPICS) {
    const result = explainClosingRule({ topic });
    assert.deepEqual(Object.keys(result), ["answer"]);
    for (const fact of KEY_FACTS[topic]) assert.match(result.answer, fact, `${topic}: ${fact}`);
  }
});

test("an unknown topic is refused and names the topics", () => {
  for (const topic of ["", "fees", "apr", "unknown", undefined]) {
    assert.throws(
      () => explainClosingRule({ topic }),
      (error) => error instanceof Error
        && /fee_limits/.test(error.message)
        && /interest_rate/.test(error.message)
        && /appraisal_copy/.test(error.message)
        && /complaint/.test(error.message)
        && /after_closing/.test(error.message),
    );
  }
});

test("explain_closing_rule makes no fetch", async () => {
  const previousFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error("explain_closing_rule must not fetch");
  };
  try {
    const registered = [];
    globalThis.fetch = async (url) => {
      fetches += 1;
      if (String(url).endsWith("/capabilities")) return { ok: true, status: 200, json: async () => ({ items: [] }) };
      throw new Error("explain_closing_rule must not fetch");
    };
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const ruled = registered.find((d) => d.name === "explain_closing_rule");
    assert.equal(ruled.effect, "read");
    fetches = 0;
    globalThis.fetch = async () => {
      fetches += 1;
      throw new Error("explain_closing_rule must not fetch");
    };
    const result = await ruled.execute({ topic: "complaint" });
    assert.match(result.answer, /consumerfinance\.gov\/complaint/);
    const after = await ruled.execute({ topic: "after_closing" });
    assert.match(after.answer, /It is not too late to ask/);
    await assert.rejects(() => ruled.execute({ topic: "nope" }), /fee_limits.*interest_rate.*appraisal_copy.*complaint.*after_closing/);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("the closing desk instructions send too-late questions to the rule and treat a missing credit as 0", async () => {
  const hocon = await readFile(new URL("../../frontend/agent/verdict_closing_desk.hocon", import.meta.url), "utf8");
  assert.match(hocon, /whether it is too late after closing/);
  assert.match(hocon, /If only the estimated credit is given, ask for the one on the Closing Disclosure, unless they say it is gone, missing or removed: then the final credit is 0\./);
  const partner = hocon.split("\n").find((line) => line.startsWith("- For what the insurance or title company must send"));
  assert.ok(partner);
  assert.doesNotMatch(partner, /"/);
});
