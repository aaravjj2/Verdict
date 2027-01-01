// Fixed answers for the public closing desk, in this browser only.
// Each topic is a rule the chat used to carry in its instructions.

export const TOPICS = Object.freeze(["fee_limits", "interest_rate", "appraisal_copy", "complaint", "privacy"]);

const ANSWERS = Object.freeze({
  fee_limits: "Under 12 CFR 1026.19, some fees may not rise. These are the lender's, broker's and affiliates' fees, transfer taxes, and required services you could not shop for, such as the appraisal, the credit report and upfront mortgage insurance. "
    + "Some fees may rise 10% together. These are recording fees and independent companies from the lender's list, often for title insurance. "
    + "Some fees have no limit. These are homeowner's insurance, property tax, prepaid interest, escrow deposits, optional services, and companies you were free to choose that are not on the list. "
    + "A revised Loan Estimate can raise a limit only for charges affected by an allowed change, such as a changed circumstance, a request by you or a rate lock. "
    + "It must be sent within 3 business days of learning of the change or locking the rate. "
    + "You can ask what changed, when, and for a copy.",
  interest_rate: "The interest rate is not a fee and has no fee limit. Whether it may change depends on whether it was locked, so ask the lender for the lock agreement. If the APR became inaccurate, a corrected Closing Disclosure starts a new wait of three business days.",
  appraisal_copy: "When the home secures the main loan, a refinance included, the lender must give you a copy of every appraisal and other written valuation promptly when it is finished, or three business days before closing if that is sooner, unless you agreed to get it at closing. It may charge for the appraisal but not charge for the copy (12 CFR 1002.14). Ask the lender in writing.",
  complaint: "You can complain at any time to the Consumer Financial Protection Bureau at consumerfinance.gov/complaint. Your state attorney general or banking regulator may also take it. Ask the lender in writing too, and keep a copy.",
  privacy: "In this chat, what you type goes to the AI provider you chose. For Chat free, no key, that is Kilo, and free services may keep messages, so type no names, addresses or account numbers. Verdict's server reads the fee names and amounts to check them and does not save them. The check page (/check/) is more private: the AI model never gets your forms, fee names or letter. If you then ask the chat about that bill, it is told only which limits were broken and by how much.",
});

/**
 * Return the fixed answer for one closing-rule topic.
 *
 * :param topic: fee_limits, interest_rate, appraisal_copy, complaint, or privacy.
 * :return: { answer } with the text for that topic.
 */
export function explainClosingRule({ topic } = {}) {
  const key = String(topic ?? "").trim();
  if (!Object.hasOwn(ANSWERS, key)) {
    throw new Error(`Unknown topic. Use ${TOPICS.join(", ")}.`);
  }
  return { answer: ANSWERS[key] };
}
