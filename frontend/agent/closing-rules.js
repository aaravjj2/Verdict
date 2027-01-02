// Fixed answers for the public closing desk, in this browser only.
// Each topic is a rule the chat used to carry in its instructions.

export const TOPICS = Object.freeze(["fee_limits", "other_loans", "other_deals", "interest_rate", "appraisal_copy", "complaint", "after_closing", "cancel_after_signing", "photo_or_file", "fee_before_estimate", "section_j", "closing_wait"]);

const ANSWERS = Object.freeze({
  fee_limits: "Under 12 CFR 1026.19, some fees may not rise. These are the lender's, broker's and affiliates' fees, transfer taxes, and required services you could not shop for, such as the appraisal, the credit report and upfront mortgage insurance. "
    + "Some fees may rise 10% together. These are recording fees and independent companies from the lender's list, often for title insurance. "
    + "Some fees have no limit. These are homeowner's insurance, property tax, prepaid interest, escrow deposits, optional services, and companies you were free to choose that are not on the list. "
    + "A revised Loan Estimate can raise a limit only for charges affected by an allowed change, such as a changed circumstance, a request by you or a rate lock. "
    + "It must be sent within 3 business days of learning of the change or locking the rate. "
    + "You can ask what changed, when, and for a copy. "
    + "A fee that came in lower brings no refund by itself, and it cannot be set off against another fee that rose too far, except inside the 10% group, which is added up together.",
  other_loans: "These fee limits and this check do not cover a home equity line of credit (HELOC) or a reverse mortgage. For a HELOC, if a disclosed term changes before the line is opened and you decide not to open it because of that, the lender must refund all the fees you paid for the application, except when only the index moved (12 CFR 1026.40(g)). Most reverse mortgages come with a Good Faith Estimate that has its own limits (12 CFR 1024.7), which Verdict does not check. Ask the lender in writing why the fee rose. A home equity loan paid out as one lump sum is different: this check covers it.",
  other_deals: "These fee limits and this check cover a personal loan secured by real estate or a co-op. They do not cover a cash purchase, a business loan, a loan for a home you will only rent out, which the rules count as business, or a loan on a mobile home that the law does not treat as real estate, often because it comes without land (12 CFR 1026.3(a) and 1026.19(e)). Compare the final bill with the price you were quoted in writing, and ask for the reason in writing. Buying a rental building with three or more homes counts as business even if you live in one of them. With one or two homes, if you will also live in the home you rent out, for more than 14 days in the coming year, say so here and the fees can be checked.",
  interest_rate: "The interest rate is not a fee and has no fee limit. Whether it may change depends on whether it was locked, so ask the lender for the lock agreement. If the APR became inaccurate, a corrected Closing Disclosure starts a new wait of three business days.",
  appraisal_copy: "When the home secures the main loan, a refinance included, the lender must give you a copy of every appraisal and other written valuation promptly when it is finished, or three business days before closing if that is sooner, unless you agreed to get it at closing. It may charge for the appraisal but not charge for the copy (12 CFR 1002.14). Ask the lender in writing.",
  complaint: "You can complain at any time to the Consumer Financial Protection Bureau at consumerfinance.gov/complaint. Your state attorney general or banking regulator may also take it. Ask the lender in writing too, and keep a copy.",
  after_closing: "It is not too late to ask. Under 12 CFR 1026.19(f)(2)(v) a lender that went over a limit can put it right by refunding the extra and sending a corrected Closing Disclosure within 60 days after closing. After that, you can still ask the lender in writing and complain to the Consumer Financial Protection Bureau at consumerfinance.gov/complaint. Time limits for a legal claim can be as short as one year, so ask a lawyer soon if the amount matters to you.",
  cancel_after_signing: "For a loan to buy the home, federal law gives no right to cancel after you sign. For a refinance of the home you live in, you can usually cancel until midnight of the third business day after the latest of three things: signing, getting the notice of your right to cancel, and getting the required loan disclosures. Saturdays count; Sundays and federal holidays do not. On such a refinance the lender pays the money to you only after that time has passed. You can waive this right only for a real personal financial emergency, in a dated letter of your own that everyone who can cancel signs. If you refinance with the same lender, it covers only new money above the total of the old balance, any unpaid interest on it and the refinance costs. It does not cover a second home or a rental (12 CFR 1026.23). The notice gives the last day and says how to cancel. Do it in writing, and ask a lawyer if the deadline is close.",
  photo_or_file: "This chat cannot open photos or files. The bill check page (/check/) reads the Loan Estimate and Closing Disclosure as PDF files from your lender. It does not read photos or scans. You can also type each fee that changed here, with its estimated and final amount, without names, addresses or account numbers.",
  fee_before_estimate: "Before you have the Loan Estimate and have said that you want to go ahead, nobody may charge you a fee for the mortgage application, with one exception: a reasonable fee for getting your credit report (12 CFR 1026.19(e)(2)(i)). So an application, appraisal or processing fee should wait. The lender must send the Loan Estimate within 3 business days of receiving your application. If you were charged too early, ask the lender in writing to return it.",
  section_j: "Section J is Total Closing Costs, on page 2 of both forms. Its Lender Credits line is what the lender gives you toward your costs. If part of it repays fees that went over the legal limit, the Closing Disclosure must say so there, with the amount (12 CFR 1026.38(h)(3)). The form does not show money the lender still owes you. To find that, give each fee that rose here, with its estimated and final amount, or upload both forms on the bill check page (/check/).",
  closing_wait: "You must have the Closing Disclosure at least three business days before closing. Every day counts except Sundays and federal holidays such as New Year's Day and Martin Luther King Jr. Day, so Saturdays count. A lender cannot waive the wait for you. You can waive it only after you have the form, for a real personal financial emergency such as a foreclosure sale, in a dated letter of your own that describes it, says you waive or change the wait, and is signed by everyone who owes the loan; a printed form is not allowed (12 CFR 1026.19(f)(1)(iv)). If two people borrow to buy a home, the form may go to either one. If you refinance the home you live in, each person who can cancel must get it (12 CFR 1026.17(d)).",
});

/**
 * Return the fixed answer for one closing-rule topic.
 *
 * :param topic: fee_limits, other_loans, other_deals, interest_rate, appraisal_copy, complaint, after_closing, cancel_after_signing, photo_or_file, fee_before_estimate, section_j or closing_wait.
 * :return: { answer } with the text for that topic.
 */
export function explainClosingRule({ topic } = {}) {
  const key = String(topic ?? "").trim();
  if (!Object.hasOwn(ANSWERS, key)) {
    throw new Error(`Unknown topic. Use ${TOPICS.join(", ")}.`);
  }
  return { answer: ANSWERS[key] };
}
