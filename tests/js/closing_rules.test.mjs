// Browser-only closing-rule answers. Run: node --test tests/js/closing_rules.test.mjs

import assert from "node:assert/strict";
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
  privacy: [
    /AI provider you chose/,
    /Kilo/,
    /type no names, addresses or account numbers/,
    /does not save them/,
    /\/check\//,
    /which limits were broken and by how much/,
  ],
};

test("each topic returns its key facts", () => {
  assert.deepEqual([...TOPICS], ["fee_limits", "interest_rate", "appraisal_copy", "complaint", "privacy"]);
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
        && /privacy/.test(error.message),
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
    await assert.rejects(() => ruled.execute({ topic: "nope" }), /fee_limits.*interest_rate.*appraisal_copy.*complaint.*privacy/);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});
