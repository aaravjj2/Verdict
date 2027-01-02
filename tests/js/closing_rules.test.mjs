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
    /A fee that came in lower brings no refund by itself/,
    /cannot be set off against another fee that rose too far/,
    /except inside the 10% group, which is added up together/,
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
  cancel_after_signing: [
    /loan to buy the home/,
    /no right to cancel after you sign/,
    /refinance of the home you live in/,
    /midnight of the third business day/,
    /Saturdays count/,
    /Sundays and federal holidays do not/,
    /On such a refinance the lender pays the money to you only after that time has passed/,
    /same lender/,
    /new money above the total of the old balance, any unpaid interest/,
    /second home or a rental/,
    /12 CFR 1026\.23/,
    /gives the last day/,
    /ask a lawyer if the deadline is close/,
  ],
  photo_or_file: [
    /cannot open photos or files/,
    /\/check\//,
    /PDF files from your lender/,
    /does not read photos or scans/,
    /type each fee that changed here/,
    /without names, addresses or account numbers/,
  ],
  fee_before_estimate: [
    /Before you have the Loan Estimate/,
    /said that you want to go ahead/,
    /nobody may charge you a fee for the mortgage application/,
    /reasonable fee for getting your credit report/,
    /12 CFR 1026\.19\(e\)\(2\)\(i\)/,
    /application, appraisal or processing fee should wait/,
    /within 3 business days of receiving your application/,
    /ask the lender in writing to return it/,
  ],
  other_loans: [
    /do not cover a home equity line of credit \(HELOC\) or a reverse mortgage/,
    /12 CFR 1026\.40\(g\)/,
    /Good Faith Estimate/,
    /12 CFR 1024\.7/,
    /Ask the lender in writing why the fee rose/,
    /home equity loan paid out as one lump sum/,
  ],
  other_deals: [
    /personal loan secured by real estate or a co-op/,
    /do not cover a cash purchase, a business loan/,
    /home you will only rent out/,
    /mobile home that the law does not treat as real estate/,
    /12 CFR 1026\.3\(a\) and 1026\.19\(e\)/,
    /Compare the final bill with the price you were quoted in writing/,
    /also live in the home you rent out, for more than 14 days/,
  ],
  section_j: [
    /Section J is Total Closing Costs/,
    /page 2 of both forms/,
    /Lender Credits line/,
    /12 CFR 1026\.38\(h\)\(3\)/,
    /does not show money the lender still owes you/,
    /estimated and final amount/,
    /\/check\//,
  ],
  closing_wait: [
    /at least three business days before closing/,
    /Every day counts except Sundays and federal holidays/,
    /New Year's Day and Martin Luther King Jr\. Day/,
    /Saturdays count/,
    /A lender cannot waive the wait for you/,
    /foreclosure sale/,
    /dated letter of your own/,
    /signed by everyone who owes the loan/,
    /printed form is not allowed/,
    /12 CFR 1026\.19\(f\)\(1\)\(iv\)/,
    /the form may go to either one/,
    /each person who can cancel must get it/,
    /12 CFR 1026\.17\(d\)/,
  ],
  wire_instructions: [
    /Do not send the money on an email alone/,
    /Fake wire instructions/,
    /changed instructions are a warning sign/,
    /number you got in person or from its own website/,
    /Do not reply to the email or use its links/,
    /recall the wire/,
    /ic3\.gov/,
    /This chat cannot check wire instructions/,
  ],
  owners_title: [
    /owner's title policy protects you/,
    /lender's title policy protects the lender/,
    /Other Costs in Section H/,
    /optional/,
    /12 CFR 1026\.38\(g\)\(4\)/,
    /purchase contract/,
    /no limit under the fee rules/,
  ],
  form_error: [
    /correct the form before you close/,
    /business day before closing/,
    /12 CFR 1026\.19\(f\)\(2\)\(i\)/,
    /misspelled name does not start a new three-day wait/,
    /60 days to correct such an error/,
    /12 CFR 1026\.19\(f\)\(2\)\(iv\)/,
    /note and the deed/,
    /wrong loan amount/,
  ],
  lender_backs_out: [
    /lender can still turn the loan down until it closes/,
    /credit, job, debts or the home's value changed/,
    /approval or commitment letter/,
    /in writing within 30 days/,
    /12 CFR 1002\.9/,
    /financing deadline that protects your deposit/,
    /avoid new debts and big purchases/,
  ],
  escrow_deposit: [
    /fee limits do not cover an escrow deposit/,
    /cushion of at most one sixth/,
    /about two months, or less if your state or your loan papers say so/,
    /12 CFR 1024\.17\(c\)/,
    /cannot tell from the deposit alone/,
    /Section G of the Closing Disclosure/,
    /initial escrow account statement/,
  ],
  prepayment_penalty: [
    /ask the lender in writing, before you sign/,
    /Page 1 of both forms/,
    /new three-business-day wait starts/,
    /12 CFR 1026\.19\(f\)\(2\)\(ii\)/,
    /at most 2% of the balance/,
    /1% in the third/,
    /12 CFR 1026\.43\(g\)/,
  ],
  monthly_payment: [
    /fee limits do not cover the monthly payment/,
    /interest rate, the loan amount, the loan term or type, property tax/,
    /Projected Payments on page 1 of both forms/,
    /principal and interest, mortgage insurance, and estimated escrow/,
    /ask the lender why in writing before you sign/,
    /which tax or insurance bill it used/,
  ],
  pmi: [
    /private mortgage insurance that you pay on a loan for the single-family home you live in/,
    /80% of the home's original value/,
    /lower of the price and the appraisal/,
    /78%/,
    /12 U\.S\.C\. 4901 and 4902/,
    /FHA insurance, insurance the lender pays and loans marked high risk follow other rules/,
    /or the appraisal used for a refinance/,
  ],
};

test("each topic returns its key facts", () => {
  assert.deepEqual([...TOPICS], ["fee_limits", "other_loans", "other_deals", "interest_rate", "appraisal_copy", "complaint", "after_closing", "cancel_after_signing", "photo_or_file", "fee_before_estimate", "section_j", "closing_wait", "wire_instructions", "owners_title", "form_error", "lender_backs_out", "escrow_deposit", "prepayment_penalty", "monthly_payment", "pmi"]);
  assert.equal(explainClosingRule({ topic: "other_loans" }).answer,
    "These fee limits and this check do not cover a home equity line of credit (HELOC) or a reverse mortgage. For a HELOC, if a disclosed term changes before the line is opened and you decide not to open it because of that, the lender must refund all the fees you paid for the application, except when only the index moved (12 CFR 1026.40(g)). Most reverse mortgages come with a Good Faith Estimate that has its own limits (12 CFR 1024.7), which Verdict does not check. Ask the lender in writing why the fee rose. A home equity loan paid out as one lump sum is different: this check covers it.");
  assert.equal(explainClosingRule({ topic: "other_deals" }).answer,
    "These fee limits and this check cover a personal loan secured by real estate or a co-op. They do not cover a cash purchase, a business loan, a loan for a home you will only rent out, which the rules count as business, or a loan on a mobile home that the law does not treat as real estate, often because it comes without land (12 CFR 1026.3(a) and 1026.19(e)). Compare the final bill with the price you were quoted in writing, and ask for the reason in writing. Buying a rental building with three or more homes counts as business even if you live in one of them. With one or two homes, if you will also live in the home you rent out, for more than 14 days in the coming year, say so here and the fees can be checked.");
  assert.equal(explainClosingRule({ topic: "after_closing" }).answer,
    "It is not too late to ask. Under 12 CFR 1026.19(f)(2)(v) a lender that went over a limit can put it right by refunding the extra and sending a corrected Closing Disclosure within 60 days after closing. After that, you can still ask the lender in writing and complain to the Consumer Financial Protection Bureau at consumerfinance.gov/complaint. Time limits for a legal claim can be as short as one year, so ask a lawyer soon if the amount matters to you.");
  assert.equal(explainClosingRule({ topic: "cancel_after_signing" }).answer,
    "For a loan to buy the home, federal law gives no right to cancel after you sign. For a refinance of the home you live in, you can usually cancel until midnight of the third business day after the latest of three things: signing, getting the notice of your right to cancel, and getting the required loan disclosures. Saturdays count; Sundays and federal holidays do not. On such a refinance the lender pays the money to you only after that time has passed. You can waive this right only for a real personal financial emergency, in a dated letter of your own that everyone who can cancel signs. If you refinance with the same lender, it covers only new money above the total of the old balance, any unpaid interest on it and the refinance costs. It does not cover a second home or a rental (12 CFR 1026.23). The notice gives the last day and says how to cancel. Do it in writing, and ask a lawyer if the deadline is close.");
  assert.equal(explainClosingRule({ topic: "closing_wait" }).answer,
    "You must have the Closing Disclosure at least three business days before closing. Every day counts except Sundays and federal holidays such as New Year's Day and Martin Luther King Jr. Day, so Saturdays count. A lender cannot waive the wait for you. You can waive it only after you have the form, for a real personal financial emergency such as a foreclosure sale, in a dated letter of your own that describes it, says you waive or change the wait, and is signed by everyone who owes the loan; a printed form is not allowed (12 CFR 1026.19(f)(1)(iv)). If two people borrow to buy a home, the form may go to either one. If you refinance the home you live in, each person who can cancel must get it (12 CFR 1026.17(d)).");
  assert.equal(explainClosingRule({ topic: "photo_or_file" }).answer,
    "This chat cannot open photos or files. The bill check page (/check/) reads the Loan Estimate and Closing Disclosure as PDF files from your lender. It does not read photos or scans. You can also type each fee that changed here, with its estimated and final amount, without names, addresses or account numbers.");
  assert.equal(explainClosingRule({ topic: "fee_before_estimate" }).answer,
    "Before you have the Loan Estimate and have said that you want to go ahead, nobody may charge you a fee for the mortgage application, with one exception: a reasonable fee for getting your credit report (12 CFR 1026.19(e)(2)(i)). So an application, appraisal or processing fee should wait. The lender must send the Loan Estimate within 3 business days of receiving your application. If you were charged too early, ask the lender in writing to return it.");
  assert.equal(explainClosingRule({ topic: "section_j" }).answer,
    "Section J is Total Closing Costs, on page 2 of both forms. Its Lender Credits line is what the lender gives you toward your costs. If part of it repays fees that went over the legal limit, the Closing Disclosure must say so there, with the amount (12 CFR 1026.38(h)(3)). The form does not show money the lender still owes you. To find that, give each fee that rose here, with its estimated and final amount, or upload both forms on the bill check page (/check/).");
  assert.equal(explainClosingRule({ topic: "wire_instructions" }).answer,
    "Do not send the money on an email alone. Fake wire instructions that look like they come from the title company are a common fraud at closing, and changed instructions are a warning sign. Call the title company on a number you got in person or from its own website, not from the email or an earlier email thread, and ask them to read the account details to you. Do not reply to the email or use its links. If you already sent money, call your bank at once and ask it to recall the wire, then report it at ic3.gov. This chat cannot check wire instructions.");
  assert.equal(explainClosingRule({ topic: "owners_title" }).answer,
    "An owner's title policy protects you; the lender's title policy protects the lender. Lenders usually require only the lender's policy. If yours does not require the owner's policy, the Closing Disclosure lists it under Other Costs in Section H with the word optional (12 CFR 1026.38(g)(4)). Your purchase contract may still require it or say who pays for it, so read that first. Without it, a later claim against your ownership is yours to pay for. Ask the title company what it covers and what it costs to leave it out. If the lender does not require it, this fee has no limit under the fee rules.");
  assert.equal(explainClosingRule({ topic: "form_error" }).answer,
    "Ask the lender and the settlement agent in writing to correct the form before you close, and say exactly what is wrong. You can ask to see the corrected Closing Disclosure the business day before closing, and you must have it by closing (12 CFR 1026.19(f)(2)(i)). A misspelled name does not start a new three-day wait, and after closing the lender has 60 days to correct such an error (12 CFR 1026.19(f)(2)(iv)). Check that your name is also right on the note and the deed. A wrong loan amount is more serious: compare it with your Loan Estimate and ask the lender to explain it in writing before you sign.");
  assert.equal(explainClosingRule({ topic: "lender_backs_out" }).answer,
    "Yes, a lender can still turn the loan down until it closes, for example if your credit, job, debts or the home's value changed, or a condition in your approval was not met. An approval or commitment letter usually lists those conditions. If the lender turns you down, it must tell you in writing within 30 days and give the reasons or say that you can ask for them (12 CFR 1002.9). Ask today what changed and whether it can be fixed. Tell your real estate agent or lawyer at once: your purchase contract may have a financing deadline that protects your deposit. Until you close, avoid new debts and big purchases.");
  assert.equal(explainClosingRule({ topic: "escrow_deposit" }).answer,
    "The fee limits do not cover an escrow deposit, but another rule does. At closing the lender may collect enough that, with your monthly payments, the next tax and insurance bills are paid on time, plus a cushion of at most one sixth of a year's escrow payments, about two months, or less if your state or your loan papers say so (12 CFR 1024.17(c)). This chat cannot tell from the deposit alone whether yours is too high. Section G of the Closing Disclosure shows the months collected for each item and an aggregate adjustment that lowers the total. Ask the lender for the initial escrow account statement and check the cushion on it.");
  assert.equal(explainClosingRule({ topic: "prepayment_penalty" }).answer,
    "Do not ignore it: ask the lender in writing, before you sign, why it is there. Page 1 of both forms says whether the loan has a prepayment penalty, so compare them. If it was added after your first Closing Disclosure, a new three-business-day wait starts (12 CFR 1026.19(f)(2)(ii)). Most home loans may not have one. Where it is allowed, it ends after three years, is at most 2% of the balance you prepay in the first two years and 1% in the third, and the lender must also have offered you a loan without one (12 CFR 1026.43(g)). Check that the note you sign says the same as the corrected form.");
  assert.equal(explainClosingRule({ topic: "monthly_payment" }).answer,
    "The fee limits do not cover the monthly payment. It can go up because the interest rate, the loan amount, the loan term or type, property tax, homeowner's insurance or mortgage insurance changed. Compare Projected Payments on page 1 of both forms line by line: principal and interest, mortgage insurance, and estimated escrow. If principal and interest went up, the rate, the loan amount, the term or the type of loan changed, so ask the lender why in writing before you sign. If only escrow went up, ask which tax or insurance bill it used.");
  assert.equal(explainClosingRule({ topic: "pmi" }).answer,
    "For private mortgage insurance that you pay on a loan for the single-family home you live in, you can ask the servicer in writing to cancel it when the balance reaches 80% of the home's original value, which is the lower of the price and the appraisal when you bought it, or the appraisal used for a refinance. You must be up to date, have a good payment history, and may have to show that the value has not fallen and that there is no second loan or other lien. It must end by itself when the balance is first scheduled to reach 78%, if you are up to date (12 U.S.C. 4901 and 4902). FHA insurance, insurance the lender pays and loans marked high risk follow other rules.");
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
        && /after_closing/.test(error.message)
        && /cancel_after_signing/.test(error.message)
        && /photo_or_file/.test(error.message)
        && /fee_before_estimate/.test(error.message)
        && /other_loans/.test(error.message)
        && /other_deals/.test(error.message)
        && /section_j/.test(error.message)
        && /closing_wait/.test(error.message)
        && /wire_instructions/.test(error.message)
        && /owners_title/.test(error.message)
        && /form_error/.test(error.message)
        && /lender_backs_out/.test(error.message)
        && /escrow_deposit/.test(error.message)
        && /prepayment_penalty/.test(error.message)
        && /monthly_payment/.test(error.message)
        && /pmi/.test(error.message),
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
    const cancel = await ruled.execute({ topic: "cancel_after_signing" });
    assert.match(cancel.answer, /no right to cancel after you sign/);
    const photo = await ruled.execute({ topic: "photo_or_file" });
    assert.match(photo.answer, /cannot open photos or files/);
    const before = await ruled.execute({ topic: "fee_before_estimate" });
    assert.match(before.answer, /reasonable fee for getting your credit report/);
    const other = await ruled.execute({ topic: "other_loans" });
    assert.match(other.answer, /do not cover a home equity line of credit \(HELOC\) or a reverse mortgage/);
    const deals = await ruled.execute({ topic: "other_deals" });
    assert.match(deals.answer, /do not cover a cash purchase, a business loan/);
    const section = await ruled.execute({ topic: "section_j" });
    assert.equal(section.answer, "Section J is Total Closing Costs, on page 2 of both forms. Its Lender Credits line is what the lender gives you toward your costs. If part of it repays fees that went over the legal limit, the Closing Disclosure must say so there, with the amount (12 CFR 1026.38(h)(3)). The form does not show money the lender still owes you. To find that, give each fee that rose here, with its estimated and final amount, or upload both forms on the bill check page (/check/).");
    const wait = await ruled.execute({ topic: "closing_wait" });
    assert.match(wait.answer, /A lender cannot waive the wait for you/);
    const wire = await ruled.execute({ topic: "wire_instructions" });
    assert.match(wire.answer, /This chat cannot check wire instructions/);
    const owners = await ruled.execute({ topic: "owners_title" });
    assert.match(owners.answer, /owner's title policy protects you/);
    const form = await ruled.execute({ topic: "form_error" });
    assert.match(form.answer, /misspelled name does not start a new three-day wait/);
    const backs = await ruled.execute({ topic: "lender_backs_out" });
    assert.match(backs.answer, /lender can still turn the loan down until it closes/);
    const escrow = await ruled.execute({ topic: "escrow_deposit" });
    assert.match(escrow.answer, /fee limits do not cover an escrow deposit/);
    const penalty = await ruled.execute({ topic: "prepayment_penalty" });
    assert.match(penalty.answer, /at most 2% of the balance/);
    const payment = await ruled.execute({ topic: "monthly_payment" });
    assert.match(payment.answer, /fee limits do not cover the monthly payment/);
    const pmi = await ruled.execute({ topic: "pmi" });
    assert.match(pmi.answer, /80% of the home's original value/);
    await assert.rejects(() => ruled.execute({ topic: "nope" }), /fee_limits.*other_loans.*other_deals.*interest_rate.*appraisal_copy.*complaint.*after_closing.*cancel_after_signing.*photo_or_file.*fee_before_estimate.*section_j.*closing_wait.*wire_instructions.*owners_title.*form_error.*lender_backs_out.*escrow_deposit.*prepayment_penalty.*monthly_payment.*pmi/);
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("the five new topics are named on the explain_closing_rule action", async () => {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/capabilities")) return { ok: true, status: 200, json: async () => ({ items: [] }) };
    throw new Error("explain_closing_rule must not fetch");
  };
  try {
    const registered = [];
    await SiteActions.registerActions({ register: (d) => registered.push(d) });
    const ruled = registered.find((d) => d.name === "explain_closing_rule");
    assert.match(ruled.description, /whether the lender can still refuse the loan, an escrow deposit that seems too high, a prepayment penalty, a higher monthly payment, when mortgage insurance ends/);
    for (const line of [
      "lender_backs_out: whether the lender can still refuse, cancel or delay the loan before closing.",
      "escrow_deposit: whether the deposit into the escrow or impound account at closing is too much. Not a deposit that differs from the estimate; that is the bill check.",
      "prepayment_penalty: a prepayment penalty on the form, whether one is allowed, or how large it may be.",
      "monthly_payment: why the monthly payment went up or whether it may.",
      "pmi: when private mortgage insurance can be cancelled or ends.",
    ]) {
      assert.match(ruled.inputSchema.properties.topic.description, new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    }
    assert.deepEqual(ruled.inputSchema.properties.topic.enum.slice(-5), ["lender_backs_out", "escrow_deposit", "prepayment_penalty", "monthly_payment", "pmi"]);
  } finally {
    globalThis.fetch = previousFetch;
  }
});

test("the closing desk instructions send too-late questions to the rule and treat a missing credit as 0", async () => {
  const hocon = await readFile(new URL("../../frontend/agent/verdict_closing_desk.hocon", import.meta.url), "utf8");
  assert.match(hocon, /For any other question about the rules, the buyer's rights or a step before or after closing, .*call website_explain_closing_rule at once and give its answer in its words/);
  assert.match(hocon, /except for a HELOC, a reverse mortgage, a cash purchase or another deal the limits do not cover/);
  // The instructions no longer list the topics, so the tool's own description must.
  const actions = await readFile(new URL("../../frontend/agent/site-actions.js", import.meta.url), "utf8");
  for (const topic of TOPICS) assert.match(actions, new RegExp(`"${topic}: `), topic);
  for (const words of ["whether it is too late after closing", "a HELOC or reverse mortgage", "a cash purchase", "a fee charged before the Loan Estimate", "wire instructions", "a mistake on the form"]) {
    assert.ok(actions.includes(words), words);
  }
  assert.match(hocon, /If only the estimated credit is given, ask for the one on the Closing Disclosure, unless they say it is gone, missing or removed: then the final credit is 0\. A fee that is new, never seen or mentioned before \(nobody told them\) or not on the Loan Estimate has estimate 0, never the final amount, and the one amount given for it is the final: ask for neither amount and call the tool/);
  const partner = hocon.split("\n").find((line) => line.startsWith("- For what the insurance or title company must send"));
  assert.ok(partner);
  assert.doesNotMatch(partner, /"/);
  assert.match(partner, /coverage amount, not coverage_amount_minor; an amount, without the word cents/);
});
