// Read-only site actions for the public closing desk.
// agent-manifest.json loads this module through "actions.module". Only the names in
// "actions.agentTools" become model tools, called website_<name>.
//
// Every catalog action is one request against FastAPI's /v1/public surface. The backend catalog
// supplies the descriptions and schemas, so nothing about the capabilities is copied here, and
// the allowlist below rejects anything that is not one of the capabilities listed. All are reads;
// check_closing_bill is a POST only so that a person's figures stay out of addresses and logs.
// check_closing_date and explain_closing_rule are worked out in this browser and make no request.
// There is no write, approval, partner or model call in this module.

/** The public capabilities this site may register. Anything else is ignored. */
export const READ_CAPABILITIES = Object.freeze([
  "get_case_status",
  "list_evidence_findings",
  "list_outstanding_evidence_requirements",
  "explain_tolerance_findings",
  "get_audit_summary",
  "get_review_authorization_status",
]);

/** The one capability that takes a person's own figures instead of a demo case. */
import { money, toMinor } from "../lib/format.js";
import { cancelDeadline, cancelPaidFrom, closingDate } from "./closing-date.js";
import { explainClosingRule, TOPICS } from "./closing-rules.js";
import { findingsOnly, privateBill } from "./private-bill.js";

export const BILL_CHECK = "check_closing_bill";
export const DATE_CHECK = "check_closing_date";
export const RULE_EXPLAIN = "explain_closing_rule";

const ALLOWED = new Set([...READ_CAPABILITIES, BILL_CHECK]);

const DATE_CHECK_ACTION = Object.freeze({
  name: DATE_CHECK,
  description: "Say whether a Closing Disclosure came in time to close, or the earliest day they can close. "
    + "Pass arrived only for the day it came, was received or was handed over. Pass sent for the day the lender sent, mailed or emailed it, when no arrival day is given. "
    + "Pass changed only if they mention a corrected form or a changed loan: product if a fixed rate became adjustable or the reverse, unknown if they did not say what changed, other for fees, dates, names or cash to close. "
    + "Pass closing if they gave a closing day. Weekdays or dates. Read only.",
  effect: "read",
  inputSchema: {
    type: "object",
    properties: {
      arrived: { type: "string", maxLength: 40, description: "Weekday or date the visitor got, received or was handed the Closing Disclosure. Not the day it was sent." },
      sent: { type: "string", maxLength: 40, description: "Weekday or date the lender sent, mailed or emailed it, when no arrival day is given." },
      closing: { type: "string", maxLength: 40, description: "Weekday or date they plan to close, if they gave one." },
      changed: {
        type: "string",
        enum: ["apr", "product", "prepayment_penalty", "other", "unknown"],
        description: "Only when a corrected form or a changed loan is mentioned. product for fixed to adjustable or the reverse, or an added balloon or interest-only part. unknown if they did not say what changed. other for fees, dates, names or cash to close.",
      },
    },
    additionalProperties: false,
  },
  timeoutMs: 20000,
  execute: async (args) => {
    // A model once worked out made-up dates for a question about a sample case.
    const said = visitorMessages().join("\n"); // empty when another site calls this with no chat
    // The newest message alone: one question about waiving must not answer every later one.
    const newest = visitorMessages().at(-1) || "";
    if (asksToWaiveWait(newest)) return explainClosingRule({ topic: "closing_wait" });
    if (asksWhenPaidAfterRefinance(newest) || RIGHT_TO_CANCEL.test(newest)) return explainCancel(newest);
    if (said && !/\bclos(?:e|es|ed|ing)\b|disclosure|\bCD\b|\bsign|\bwait|\bcorrected\b/i.test(said)) {
      throw new Error("No date was worked out: the visitor did not ask about a closing date. Answer the question they asked.");
    }
    const result = closingDate(asVisitorSaid(args));
    if (twoReceiptDays(visitorMessages().slice(-2).join("\n")) && typeof result?.answer === "string") {
      return { ...result, answer: `${result.answer} If this is a refinance of the home you live in, count from the later day. If you are buying, the earlier day counts.` };
    }
    return result;
  },
});

const RULE_EXPLAIN_ACTION = Object.freeze({
  name: RULE_EXPLAIN,
  description: "Give the rule in plain words when they ask about fee limits, a HELOC or reverse mortgage, a cash purchase, a rental or business property, a mobile home without land, a revised Loan Estimate, a fee charged before the Loan Estimate, a changed interest rate, a copy of the appraisal, where to complain, whether it is too late after closing, cancelling after signing, when a refinance or cash-out pays the money, whether this chat can read a photo or file, wire instructions, whether owner's title insurance is needed, a mistake on the form, whether the lender can still refuse the loan, an escrow deposit that seems too high, a prepayment penalty, a higher monthly payment, when mortgage insurance ends, or a lender that refuses or does not answer. Read only.",
  effect: "read",
  inputSchema: {
    type: "object",
    properties: {
      topic: {
        type: "string",
        enum: [...TOPICS],
        description: "fee_limits: which fees may rise, may not rise, may rise 10% together, have no limit, a revised Loan Estimate, or a changed circumstance. "
          + "other_loans: a home equity line of credit (HELOC) or a reverse mortgage, which these fee limits do not cover. A home equity loan paid out as one lump sum is covered. "
          + "other_deals: a cash purchase, a business loan, a home they will only rent out, or a mobile home the law does not treat as real estate, often without land. "
          + "interest_rate: whether the interest rate may change, or a rate lock. A new wait before closing is check_closing_date instead. "
          + "appraisal_copy: a copy of the appraisal or another written valuation. "
          + "complaint: where to complain, or what to do when the lender refuses or does not answer. "
          + "after_closing: whether it is too late after closing. "
          + "cancel_after_signing: whether they can cancel after signing, or when the lender pays the money after a refinance or cash-out. "
          + "photo_or_file: whether this chat can read a photo or file. "
          + "fee_before_estimate: whether a fee may be charged before the Loan Estimate or before they agree to go ahead. "
          + "section_j: what Section J or the Lender Credits line means, or where the form shows what the lender owes or repaid. "
          + "closing_wait: the three-business-day wait in general, which days count, waiving it, or two borrowers who got the form on different days. "
          + "wire_instructions: an email, text or call about wiring money, a down payment or closing funds, or changed payment details. "
          + "owners_title: whether they must buy owner's title insurance, or what it is for. Not whether its price may rise; that is the bill check. "
          + "form_error: a mistake on the Closing Disclosure, such as a misspelled name, a wrong address or a wrong loan amount. Not a fee that went up. "
          + "lender_backs_out: whether the lender can still refuse, cancel or delay the loan before closing. "
          + "escrow_deposit: whether the deposit into the escrow or impound account at closing is too much. Not a deposit that differs from the estimate; that is the bill check. "
          + "prepayment_penalty: a prepayment penalty on the form, whether one is allowed, or how large it may be. "
          + "monthly_payment: why the monthly payment went up or whether it may. "
          + "pmi: when private mortgage insurance can be cancelled or ends.",
      },
    },
    required: ["topic"],
    additionalProperties: false,
  },
  timeoutMs: 20000,
  execute: async (args) => {
    const other = otherLoan();
    if (args?.topic === "fee_limits" && other === "own") return explainClosingRule({ topic: "other_loans" });
    if (args?.topic === "fee_limits" && otherDeal()) return explainClosingRule({ topic: "other_deals" });
    if (args?.topic === "other_loans" && other === "aside") {
      throw new Error("The visitor's new loan only pays off or replaces that one, so the fee limits cover it. Check the fees they gave with the bill check, or use topic fee_limits.");
    }
    if (args?.topic === "cancel_after_signing") return explainCancel(visitorMessages().at(-1) || "");
    const rule = explainRule(args);
    // Money already sent: the bank comes first.
    if (args?.topic === "wire_instructions" && /\b(?:i|we)(?:['’]ve| have)?\s+(?:(?:just|already)\s+)?(?:wired|sent|transferred|paid)\b/i.test(visitorMessages().at(-1) || "")) {
      return { ...rule, answer: `Call your bank now and ask it to recall the wire. Then report it at ic3.gov and call the title company on a number from its own website. ${rule.answer}` };
    }
    return rule;
  },
});

/** Same-origin API root in a browser; empty in non-browser tests that stub fetch. */
function apiRoot() {
  return typeof location !== "undefined" && /^https?:$/.test(location.protocol || "") ? location.origin : "";
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Whether the text names this day and month, in any usual form: December 18, 18-Dec-26, 12/18, 2026-12-18. */
export function namesDate(text, date) {
  const [, month, day] = String(date).split("-").map(Number);
  if (!month || !day) return false;
  const said = String(text || "").replace(/\$\s*\d[\d,]*(?:\.\d+)?/g, " ");
  const has = (n) => new RegExp(`(?<!\\d)0?${n}(?:st|nd|rd|th)?(?!\\d)`, "i").test(said);
  const digits = new RegExp(`(?<!\\d)(?:0?${month}[/.-]0?${day}|0?${day}[/.-]0?${month})(?!\\d)`);
  return digits.test(said) || (has(day) && new RegExp(`(?<![a-z])${MONTHS[month - 1]}[a-z]*`, "i").test(said));
}

/** The visitor's own messages in this chat. Empty when there is no document (tests stub fetch). */
function visitorMessages() {
  try {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return [];
    return [...document.querySelectorAll("#ns-msgs .ns-msg.user")].map((node) => node.textContent || "");
  } catch {
    return [];
  }
}

const CORRECTED = /\b(?:correct|chang|new|revis|updat|amend|another|second|again|re-?(?:issued?|disclos|sen[dt])|apr\b|prepayment)/i;
const SENT = /\b(?:sent|send|mail|e-?mail|post)(?:ed|s)?\b/i;
const CAME = /\b(?:got|gotten|received?|came|come|arrived?|handed|delivered|picked up|signed|opened|read|downloaded|saw)\b/i;
const HELD = /\b(?:have|had)\s+(?:it|them|(?:the|my|our|a)\s+(?:(?:new|corrected|updated|revised|copy of the)\s+)?(?:closing\s+disclosure|disclosure|form|cd|papers?))\b/i;
const NOT_RECEIPT = /\b(?:never|not|(?:have|has|had|do|does|did)n['’]?t|(?:have|has|had|do|does|did)\s+not)\s+(?:yet\s+)?(?:been\s+)?(?:actually\s+)?(?:got|gotten|get|have|had|received?|seen|see|open(?:ed)?|came|come|arrived?|delivered|signed|read|downloaded|handed)\b|\b(?:have|has|had)\s+not\b/gi;

/** have, had and get count as receipt only as possession or a past got, never when negated or used as auxiliaries. */
function receiptSaid(said) {
  const text = String(said || "").replace(NOT_RECEIPT, " ");
  return CAME.test(text) || HELD.test(text);
}

const WEEKDAY_OR_DATE = "(?:(?:sun|mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?)(?:day)?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2}|\\d{1,2}\\/\\d{1,2}|\\d{4}-\\d{1,2}-\\d{1,2})";
const GOT_ON = new RegExp(`\\b(?:got|gotten|received|came|arrived)\\b(?:(?!\\bclos(?:e|ing)\\b(?!\\s+disclosure))[^.?!]){0,34}?\\b(${WEEKDAY_OR_DATE})\\b`, "gi");

/** Two borrowers who got the same form on different days. A corrected form is a second form, not a second borrower. */
function twoReceiptDays(said) {
  if (!/\b(?:wife|husband|spouse|partner|co-?borrower|other borrower)\b/i.test(said) || CORRECTED.test(said)) return false;
  const days = [...String(said).replace(NOT_RECEIPT, " ").matchAll(GOT_ON)].map((found) => found[1].toLowerCase());
  return new Set(days).size >= 2;
}

const OTHER_WAIVER = /\b(?:escrow|appraisal|fee|inspection)\s+waiver\b|\bwaiv\w*\s+(?:of\s+)?(?:(?:the|my|our|an?|any)\s+)?(?:\w+\s+)?(?:fees?|escrow|appraisal|inspection)\b/gi;
const RIGHT_TO_CANCEL = /\bright (?:to cancel|of rescission)\b|\brescission\b|\brescind\b/i;

/** Waiving the wait before closing, not a fee, escrow or the right to cancel. */
function asksToWaiveWait(said) {
  const text = said.replace(OTHER_WAIVER, " ");
  return !RIGHT_TO_CANCEL.test(text)
    && /\b(?:waiv\w*|skip|sign away|give up)\b[^.?!,]{0,40}\b(?:wait\w*|(?:three|3)[- ](?:business[- ])?days?|clos\w+)\b|\bwaiver\b/i.test(text);
}

/** When they get the money after a refinance, not a fee refund, a closing day or cash they bring. */
function asksWhenPaidAfterRefinance(said) {
  return /\b(?:refinanc\w*|cash[- ]out)\b/i.test(said)
    && /\bwhen\b[^.?!]{0,30}\b(?:get|receive|paid|pays?|have|see|released|disbursed?|sent)\b/i.test(said)
    && /\b(?:money|funds|proceeds|paid|pays? out)\b|\bcash\b(?!-out| out refi)/i.test(said)
    && !/\brefund\b|\bwhen (?:can|could|may|do|will|should) (?:i|we) (?:close|sign)\b|\b(?:cash|funds|money) (?:to|for|at) clos/i.test(said);
}

/** The right to cancel, with its last day worked out when they name the day they sign a refinance. */
function explainCancel(said) {
  const rule = explainClosingRule({ topic: "cancel_after_signing" });
  const deadline = /\b(?:refinanc\w*|cash[- ]out)\b/i.test(said) && /\b(?:sign|clos)/i.test(said) ? cancelDeadline(said) : "";
  if (!deadline) return rule;
  if (!asksWhenPaidAfterRefinance(said)) return { ...rule, answer: `${deadline}${rule.answer}` };
  const rest = deadline.replace(" The lender can pay the money to you after that.", "");
  // Short on purpose: given the whole rule, a model added that Saturdays do not count and that a cash-out pays at once.
  return { ...rule, answer: `${cancelPaidFrom(said)} ${rest}Saturdays count. A cash-out refinance of the home you live in has the same wait; a loan to buy a home, or on a second home or a rental, does not (12 CFR 1026.23).` };
}

// The loan product of 12 CFR 1026.37(a)(10): fixed or adjustable, and a balloon or interest-only part. Not the loan's length, or FHA.
const VARIABLE = "(?:adjustable|variable|ARM|interest[- ]only)";
const PRODUCT_CHANGED = new RegExp(`\\bfixed\\b[^.?!]{0,25}\\b(?:to|into)\\b[^.?!]{0,15}\\b${VARIABLE}\\b|\\b${VARIABLE}\\b[^.?!]{0,25}\\b(?:to|into)\\b[^.?!]{0,15}\\bfixed\\b`
  + "|\\b(?:added|adds|now has) (?:an? )?(?:balloon|interest[- ]only)\\b", "i");

/** A date without a year the visitor never typed. A model once put "January 8" in the year before. */
function withoutMadeUpYear(day) {
  const year = String(day ?? "").match(/\b(?:19|20)\d{2}\b/)?.[0];
  if (!year || new RegExp(`\\b${year}\\b|/${year.slice(2)}\\b`).test(visitorMessages().join("\n"))) return day;
  const iso = String(day).trim().match(/^\d{4}-(\d{1,2})-(\d{1,2})(?:T.*)?$/);
  return iso ? `${iso[1]}/${iso[2]}` : String(day).replace(new RegExp(`(?:,|/)?\\s*\\b${year}\\b`), "").trim();
}

/** A model once called a first form corrected, and the day a form was sent the day it came: the visitor's words decide. */
export function asVisitorSaid({ arrived, sent, closing, changed } = {}) {
  const said = visitorMessages().slice(-2).join("\n");
  if (!said) return { arrived, sent, closing, changed };
  [arrived, sent, closing] = [arrived, sent, closing].map(withoutMadeUpYear);
  const onlySent = arrived && SENT.test(said) && !receiptSaid(said);
  const day = closing || said.match(/\bclos(?:e|es|ing)\b[^.?!]{0,20}\b(today|tomorrow)\b/i)?.[1];
  // The product alone starts a new wait, whatever else changed. A model once named only the APR.
  const product = PRODUCT_CHANGED.test(said);
  const told = product ? "product" : changed === "unknown" && /\bAPR\b/i.test(said) ? "apr" : changed;
  return { arrived: onlySent ? undefined : arrived, sent: onlySent ? sent || arrived : sent, closing: day, changed: product || CORRECTED.test(said) ? told : undefined };
}

/** Drop a closing_date the visitor never gave. */
export function withoutGuessedDate(args) {
  if (!args || typeof args !== "object" || !args.closing_date) return args;
  if (namesDate(visitorMessages().join("\n"), args.closing_date)) return args;
  const { closing_date: _dropped, ...rest } = args;
  return rest;
}

// A wrong guess is wrong by the whole rise: a company the visitor found has no limit, a listed one may rise 10%, a required one not at all.
const WHO_CHOSE = /\b(?:chose|chosen|choose|picked|selected|shopped|hired|myself|ourselves|list|listed|requires?|required|affiliated?|my own (?:title|settlement|escrow|company)|(?:made|makes|forced) (?:me|us) (?:to )?(?:use|go with)|(?<!\b(?:never|not|no)\s)(?<!n['’]t\s)(?:told|tells) (?:me|us) (?:to )?(?:use|go with)|(?<!(?:\b(?:do|did|not|never|if)|n['’]t) (?:(?:I|we) )?)(?:had|have) to use (?:them|their|that|this|the)|(?:lender|bank|broker) insist(?:s|ed)|found (?:them|it|the|a|my|our|this)|(?<!(?:\bnot|n['’]?t) (?:the |my |our )?)lender['’]?s (?:pick|choice)(?![^.?!]*\?)|no choice(?!\s+but\b)|(?:couldn['’]?t|could not) shop(?! around)|not allowed to shop|assigned by the lender)\b/i;
const AMOUNT = /\$\s*\d|\d,\d{3}|(?<!\d)(?!20[2-9]\d(?!\d))\d{3}/;
// Money put into an escrow account is not an escrow company's fee. Taxes, dues, insurance premiums, reserves and accounts are not either, even when the word comes before escrow.
const ACCOUNT_COST = /\b(?:tax(?:es)?|dues|premiums?|reserves?|accounts?)\b|\b(?:homeowners?|hazard|property|mortgage|flood)(?:['’]s)?\s+insurance\b|\binsurance\s+escrow\b|\bescrow\s+(?:deposit|account|reserve|cushion|payment|balance|impound|shortage|waiver)\b|\binitial\s+escrow\b/i;
const TITLE_FEE = /title|settlement|escrow(?!\s+(?:deposit|account|reserve|cushion|payment|balance|impound|shortage|waiver|tax|insurance))/i;

/** Whether the text is a title or escrow company fee, not taxes, dues, a premium, a reserve or an account. */
function isTitleFee(text) {
  const said = String(text || "");
  if (!said) return false;
  if (isAccountCost(said)) return false;
  return TITLE_FEE.test(said);
}

/** Whether the line is taxes, dues, an insurance premium, a reserve or an account, not a company fee. */
function isAccountCost(text) {
  const said = String(text || "");
  return ACCOUNT_COST.test(said) && !/\b(?:title|settlement)\b/i.test(said) && !/\bescrow(?:\s+company)?\s+fee\b/i.test(said);
}
// A mortgage broker's fee may not rise, whoever found the broker. A real estate or insurance broker is someone else.
const BROKER_FEE = /\bbroker(?:['’]?s)?\b/i;
const OTHER_BROKER = /\b(?:real estate|realtor|realty|commission|agent|insurance)\b|\b(?:buyer|seller|listing)(?:['’]?s)?\s+broker/i;

const REAL_ESTATE_FEE = /\b(?:real estate|realtor|realty)\b|\b(?:buyer|seller|listing)(?:['’]?s)?\s+broker/i;

/** Whether this line is the mortgage broker's fee: by its own name, else by the visitor's last message about a broker. */
function isMortgageBrokerFee(line) {
  const name = line?.name || "";
  if (!BROKER_FEE.test(name)) return false;
  if (/\bmortgage\b/i.test(name)) return true;
  if (REAL_ESTATE_FEE.test(name) || /\binsurance\b/i.test(name)) return false;
  const said = visitorMessages().filter((message) => BROKER_FEE.test(message) || /\b(?:commission|real estate)\b/i.test(message)).at(-1) || "";
  if (/\bmortgage broker(?:['’]?s)? (?:fee|commission|charge|compensation)/i.test(said)
    && (!/\bcommission\b/i.test(name) || /\bmortgage broker(?:['’]?s)? commission/i.test(said))) return true;
  if (/\bcommission\b/i.test(name) || REAL_ESTATE_FEE.test(said)) return false;
  return /\bmortgage broker/i.test(said) || !OTHER_BROKER.test(said);
}

/**
 * Refuse a check in which the model guessed who chose a company, so that it asks. A message with no amount in it is
 * taken as the visitor's answer, so nobody is asked twice.
 */
export function askWhoChose(args) {
  const latest = visitorMessages().slice(-2);
  // A model once left the name out and filed a title fee as optional, so an unnamed line goes by the visitor's words.
  const guessed = (Array.isArray(args?.lines) ? args.lines : []).find((line) => !isMortgageBrokerFee(line)
    && !isAccountCost(line?.name)
    && (line?.kind === "own_choice" || line?.kind === "listed"
    || isTitleFee(line?.name || latest.at(-1) || "")));
  if (!guessed || !latest.length || !AMOUNT.test(latest.at(-1)) || WHO_CHOSE.test(latest.join("\n"))) return;
  // An owner's policy the lender does not require has no limit, whoever chose the company.
  if (/\bowner/i.test(guessed.name || "") && !/\blender\b[^.?!]{0,20}\b(?:requir|ma[dk]e|insist)/i.test(latest.join("\n"))) {
    if (guessed.kind === "optional") return;
    throw new Error("Nothing was checked: owner's title insurance is optional unless the lender requires it, and the visitor has not said so. Call the tool again at once with kind optional. Ask nothing.");
  }
  throw new Error("Nothing was checked: the visitor has not said who chose the company. Do not guess or give a result. Ask them now: "
    + `for "${guessed.name || "this fee"}", did the lender require that company, was it on the lender's list, or did you find it yourself?`
    + " Do not mention kinds to the visitor. After the answer: required or picked by the lender is kind no_shop, on the lender's list is listed, found it themselves is own_choice."
    + (sellerPromisedFee() ? ` Also tell the visitor: "${SELLER_PROMISE}"` : ""));
}

const PART = "(?:\\$\\s?(?!0+(?:\\.0+)?\\b)\\d|\\b[1-9]\\d+\\b|\\b(?:part|portion|half|some|all)\\b|\\bfor\\s+(?:the|my|our)\\b)";
const LENDER_PAID_PART = new RegExp(`\\blender(?:['’]s)?\\s+(?:(?:has|have|had|is|was|also|already|only|will|did|agreed\\s+to)\\s+){0,2}(?:pa(?:y|id|ys|ying)|cover(?:s|ed|ing)?|contribut(?:e|es|ed|ing))\\b(?!\\s+no\\b)[^.?!\\n]{0,60}?${PART}`
  + `|${PART}[^.?!\\n]{0,60}?\\b(?:paid|covered)\\s+by\\s+(?:the|my|our)\\s+lender\\b`, "i");
// A lender credit tied to one named fee is the lender paying part of that fee: "lender credit of $150 for my appraisal".
const LENDER_CREDIT = /\blender(?:['’]s)?\s+credits?\b|\blender\b.*?\b(?:credited|g[ai]ves?\b.*?\bcredits?)\b|\bcredits?\b.*?\b(?:from|by)\s+(?:the|my|our)\s+lender\b/;
const NEW_CLAUSE = /,\s+|;|\b(?:but|while|however)\b|\band\b(?=[^,;]*\b(?:went|rose|jumped|increased)\b)/;
// A cure is counted by the check itself, and a credit that is zero or was never given pays for nothing.
const NO_SHARE = /\bsellers?\b|\bcures?\b|\brefund|\blegal limits?\b|\b(?:no|not|never|without|zero)\b|n['’]t\b|\$\s?0+(?:\.0+)?(?![\d.,]*\d)|\b(?:removed|gone|disappeared|cancell?ed)\b/;

/** The fees a sentence ties a lender credit to, read clause by clause: the words after "for", up to the next statement. */
function lenderCreditedFees(lines, sentence) {
  if (/\b(?:cures?|legal limits?)\b/.test(sentence)) return [];
  const toward = sentence.replace(/\bcredit[\s-]*(?:reports?|scores?)\b/g, "report").split(NEW_CLAUSE)
    .filter((clause) => LENDER_CREDIT.test(clause) && !NO_SHARE.test(clause))
    .map((clause) => clause.slice(clause.indexOf("credit")).split(/\b(?:for|towards?|against|on|to cover)\b/).slice(1).join(" ")
      .split(/\b(?:is|was|went|rose|fell|dropped|instead)\b/)[0]).join(" ");
  return lines.filter((line) => namedIn(line, toward));
}

/**
 * Set aside the fees the lender paid part of, and send the visitor to the check page, which has a box for that part. Only
 * the buyer's own part counts, and neither the model nor a pattern could tell it reliably from a message: one wrong
 * reading turns "nothing owed" into a refund. The other fees are still checked.
 *
 * :return: The arguments without those fees, and the sentence to add to the result, or "" when there are none.
 */
export function withoutLenderPaid(args) {
  const lines = Array.isArray(args?.lines) ? args.lines : [];
  const aside = new Set();
  for (const message of visitorMessages()) {
    const sentences = message.toLowerCase().split(/(?<=[.?!])\s+|\n+/);
    sentences.forEach((sentence, at) => {
      if (LENDER_PAID_PART.test(sentence)) {
        const inside = lines.filter((line) => namedIn(line, sentence));
        // "The lender paid $300 of it": the name is in the sentence before or after.
        const near = inside.length ? inside : lines.filter((line) => namedIn(line, sentences.slice(Math.max(at - 1, 0), at + 2).join(" ")));
        for (const line of lines) if (near.includes(line) || !line?.name || visitorAmount(line.lender_paid) > 0) aside.add(line);
        return;
      }
      for (const line of lenderCreditedFees(lines, sentence)) aside.add(line);
    });
  }
  if (!aside.size) return { args, note: "" };
  const names = [...aside].map((line) => line.name ? `the ${line.name.toLowerCase()}` : "this fee").join(" and ");
  const { lender_credit_estimate: before, lender_credit_final: after, ...others } = args;
  // Comment 19(e)(3)(i)-5: what the lender pays toward a fee counts as credit given, so the credit alone can look short.
  const credit = holdsCredit(before) || holdsCredit(after);
  const note = `Your lender paid part of ${names}, so it was not checked here: only the part you pay yourself counts toward the limit. `
    + (credit ? "The lender credit was not checked either, because what the lender paid can be part of it. " : "")
    + "On the bill check page (/check/), enter what you pay as the final amount and the lender's part under Lender paid, or upload both forms.";
  const rest = lines.filter((line) => !aside.has(line));
  if (!rest.length) {
    throw new Error(`Nothing was checked. Say only: "${note}" Give no refund and no amounts for it, and do not work out the two parts.`);
  }
  return { args: { ...others, lines: rest }, note };
}

/** Whether the text names this fee, by any word of its name that is not a general one. */
function namedIn(line, text) {
  return String(line?.name || "").toLowerCase().split(/\W+/)
    .some((word) => word.length > 2 && !/^(?:fees?|costs?|charges?|lender|the|and|for)$/.test(word) && new RegExp(`\\b${word}`).test(text));
}

/**
 * The fixed answer, unless the visitor's last message needs a check instead. The free model asked for amounts it had
 * just been given, and took a title fee for the 10% group without asking who chose the company.
 */
export function explainRule(args) {
  const messages = visitorMessages();
  const said = messages.at(-1) || "";
  const amounts = (said.match(/\$\s?\d/g) || []).length > 1;
  const check = "If the visitor gave a fee's estimated and final amount, call website_check_closing_bill with them now, each line with its name."
    + (isTitleFee(said) ? " For the title or settlement fee, first ask who chose the company, unless they said." : "");
  // Once per message, so a message that asks two things still gets its rule on the next call.
  const turn = `${messages.length} ${args?.topic} ${said}`;
  const steer = (text) => {
    if (steered === turn) return;
    steered = turn;
    throw new Error(`${text} If that does not fit the question or is done, call this tool again for the rule.`);
  };
  if (args?.topic === "fee_limits" && amounts) steer(check);
  if ((args?.topic === "complaint" || args?.topic === "after_closing") && amounts) {
    steer(`${check} Give its result first, then also say: "${explainClosingRule(args).answer}"`);
  }
  if (args?.topic === "interest_rate" && /\bAPR\b/i.test(said) && /\bwait|\b(?:new|corrected|revised) closing disclosure\b/i.test(said)) {
    steer("Call website_check_closing_date instead, with changed apr: it says whether there is a new wait.");
  }
  if (args?.topic === "interest_rate" && PRODUCT_CHANGED.test(said) && /\bclos(?:e|es|ing)\b|\bwait|\bdelay/i.test(said)) {
    steer("Call website_check_closing_date instead, with changed product: a changed loan product starts a new three-day wait.");
  }
  return explainClosingRule(args);
}
let steered = "";

const CREDIT_WORD = /(?<!\b(?:good|bad|great|poor|tax)[\s-]+)\b(?:credit(?:s|ed|ing)?|rebates?)\b(?![\s/-]+(?:reports?|scores?|cards?|checks?|unions?|history|pulls?|inquir\w+|monitoring|bureaus?|debit)\b)/i;
const TOTAL_NAME = /^(?:(?:my|the|total|final|estimated) )*(?:cash (?:needed |due )?to close|closing costs?|loan costs?|other costs?|down ?payment|loan amount|monthly payment)(?: \([a-z]\))?$/i;
const ASK_FEES = "Ask which fees went up, with the estimated and final amount of each.";
// "seller credit", "the seller is giving me a $5,000 credit", "credit from the seller". A comma, "and" or a lender ends the search.
const SELLER_CREDIT = /\bsellers?\b(?:(?!\b(?:and|but|lender|bank|broker)\b)(?:[^.,;?!\n]|[.,](?=\d))){0,60}?\b(?:credits?|concessions?|contributions?)\b|\b(?:credits?|concessions?|contributions?)[ (–-]{1,3}(?:(?:from|by) (?:the |my |our |a )?)?sellers?\b/gi;
const SELLER_PAYS = /\bsellers?\b[^.?!\n]{0,40}\b(?:pay|pays|paying|paid|cover\w*|giv\w+|gave|promis\w+)\b/i;
const SELLER_REFUSAL = "Nothing was checked. Say: \"A seller credit comes from the purchase contract and is not covered by the lender's fee limits. "
  + "Compare it with your contract and, before closing, ask the settlement agent and your real estate agent why it differs.\" "
  + "If they also gave fees or a lender credit, call the tool again with those alone.";
const SELLER_NOTE = "A seller credit comes from the purchase contract and is not covered by the lender's fee limits, so it was not checked. "
  + "Compare it with your contract and, before closing, ask the settlement agent and your real estate agent if it differs.";
const SELLER_FEE = "Nothing was checked: a fee the seller was to pay but that is on the visitor's bill is that fee, not a seller credit. "
  + "Call the tool again at once with the fee under its own name, what the Loan Estimate showed (0 if it was not there) and what is on the bill.";
const SELLER_PAID_FEE = /\bsellers?\b[^.?!\n]{0,60}\b(?:pay(?:s|ing)?|paid|cover(?:s|ed|ing)?|promis(?:e|es|ed|ing))\b/i;
const NAMED_FEE = new RegExp("\\b(?:title|settlement|escrow|transfer tax|recording|survey|inspection|appraisal|warranty|commission|origination|underwriting|processing|(?:discount )?points|credit report|flood|notary|attorney|courier|deed|pest|termite|hoa|polic(?:y|ies))\\b"
  + "|\\b(?!(?:my|the|all|some|any|these|those|your|their|closing|of|other|lender)\\b)\\w+\\s+(?:fees?|tax(?:es)?)\\b", "i");
const CREDIT_NAME = /\b(?:credits?(?!\s+reports?\b)|concessions?|contributions?)\b/i;
export const SELLER_PROMISE = "If the seller or builder agreed to pay a fee, that promise is in the purchase contract, not in the federal fee limits checked here. Show the contract to your real estate agent or the settlement company and ask them to move the fee to the seller's side, before closing if you can.";
// The words between must not bring in a refusal or someone else: "the seller refused, so I agreed to pay the survey".
const SELLER_PROMISED = new RegExp("\\b(?:sellers?|builders?)\\b(?!['’]s? (?:\\w+ )?(?:agent|realtor|broker|attorney|lawyer))(?:(?!\\b(?:I|we|my|our|buyers?|so|but|not|never|refus\\w+)\\b|n['’]t\\b)[^.?!\\n]){0,40}?"
  + "\\b(?:(?:agree[sd]?|promis(?:e|es|ed|ing))(?: in (?:the |our |my )?(?:\\w+ )?\\w+)? to|(?:was|were|is|are|(?<=['’])s) (?:(?:supposed|meant|going) )?to|(?:has|have|had) to"
  + "|(?:said|says|told (?:me|us)|agreed|promised)(?: that)? (?:he|she|they|it)(?: (?:would|will)|['’](?:d|ll))) (?:pay|cover)\\b", "i");
const ASKED_PROMISE = /^\s*(?:is|are|was|were|do|does|did|can|could|should|would|will)\b/i;

/** Whether the visitor says the seller was to pay or cover a named fee. A credit, a refusal, a question, or the seller's agent doing something else is not that. */
export function sellerPromisedFee(said = visitorMessages()) {
  return said.some((message) => message.split(/(?<=[.?!])\s+|\n+/).some((sentence) =>
    SELLER_PROMISED.test(sentence) && (NAMED_FEE.test(sentence) || /\bclosing costs?\b/i.test(sentence)) && !ASKED_PROMISE.test(sentence)));
}

/** Whether a typed credit is a real amount. "0" and "" are not. */
function holdsCredit(value) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  const minor = toMinor(text.replace(/^[−-]/, "").replace(/^\((.*)\)$/, "$1"));
  return !Number.isFinite(minor) || minor !== 0;
}

const CREDIT_SUM = String.raw`\$\s*(?!0+(?:\.0+)?\b)\d[\d,]*(?:\.\d+)?`;
const LENDER_SIDE = String.raw`(?:(?:my|our|the)\s+)?(?:lender|bank|they)`;
const GIVEN_CREDIT = new RegExp(
  String.raw`\b${LENDER_SIDE}\b[^.?!]{0,40}\b(?:gave|gives|given|credited)\b[^.?!]{0,25}?(${CREDIT_SUM})[^.?!]{0,20}\bcredits?\b`
  + String.raw`|\b${LENDER_SIDE}\b[^.?!]{0,20}\bcredited\b\s*(?:me\s+|us\s+)?(?:with\s+|back\s+)?(${CREDIT_SUM})(?![\d,.]*\d|\s+(?:earnest|deposit))`
  + String.raw`|\b(?:there (?:is|was)|(?:i|we) (?:got|have|had|received))\b[^.?!]{0,20}(?:a |an )?(${CREDIT_SUM})\s+lender\s+credits?\b`
  + String.raw`|\bcredits?\s+of\s+(${CREDIT_SUM})\s+from\s+(?:the |my |our )?(?:lender|bank)\b`
  + String.raw`|(${CREDIT_SUM})\s+lender\s+credits?\b`
  + String.raw`|\blender\s+credits?\s+(?:of\s+)?(${CREDIT_SUM})`
  + String.raw`|\b(?:gave|given|credited)\b[^.?!]{0,20}\bcredits?\s+of\s+(${CREDIT_SUM})`,
  "i");
const GIVEN_REFUND = new RegExp(
  String.raw`\b${LENDER_SIDE}\b[^.?!]{0,30}\b(?:already\s+)?refunded\b[^.?!]{0,15}(?:me\s+|us\s+)?(${CREDIT_SUM})`
  + String.raw`|\b(?:i|we)\s+got\s+(${CREDIT_SUM})\s+back\s+from\s+(?:the |my |our )?(?:lender|bank)\b`
  + String.raw`|\b${LENDER_SIDE}\s+paid\s+(?:me|us)\s+back\s+(${CREDIT_SUM})`
  + String.raw`|\balready\s+refunded\s+(?:me\s+|us\s+)?(${CREDIT_SUM})`,
  "i");
const CREDIT_NOT_GIVEN = /\b(?:credit[\s-]*(?:reports?|scores?|cards?)|seller(?:['’]s)?\s+credits?|credits?\s+from\s+(?:the\s+)?sellers?|tax\s+credits?|promis(?:e|es|ed|ing)|offer(?:s|ed|ing)?|will(?:\s+be)?\s+(?:give|given|credit)|removed|gone|missing)\b|\$\s*0+(?:\.0+)?(?![\d.,]*\d)/i;
const REFUND_NOT_PAID = /^\s*(?:can|could|should|would|will|how|do|does|did|may)\b|\b(?:never|not|no)\b[^.?!]{0,30}\b(?:refund(?:ed)?|paid\s+(?:me|us)\s+back|got\b[^.?!]{0,20}\bback)\b|n['’]t\b[^.?!]{0,30}\b(?:refund(?:ed)?|paid\s+(?:me|us)\s+back)/i;
const FOR_THE_CURE = /\b(?:increase|overcharge[ds]?|excess|tolerance|cure|over (?:the )?(?:legal |fee )?limits?|(?:to|that) fix(?:es)?)\b/i;
// A credit on the estimate, or one that changed, is not what the lender gave in the end.
const CREDIT_ELSEWHERE = /\b(?:went|dropped|fell|shrank|reduced|cut|instead of|no longer|now (?:it|there|only|nothing|zero))\b|\b(?:estimate|LE)\b(?![^.?!]*\b(?:closing disclosure|final|CD)\b)/i;

// Any sign that the money did not come, or was taken away again, in any message: then the visitor's words are left to the model.
const NOT_IN_HAND = /\b(?:never|not|nowhere|nothing|blank|removed?|took|taken|takes?|leaves?|left|revers\w*|cancel\w*|missing|gone|still waiting|haven['’]?t|hasn['’]?t|didn['’]?t|isn['’]?t|wasn['’]?t|doesn['’]?t)\b/i;
const ABOUT_MONEY = /\b(?:credit(?:s|ed)?(?![\s-]*(?:report|score|card))|refund(?:s|ed)?|money|it|them|that)\b/i;

/** The dollar amount and the plain figure the visitor tied to a credit or refund. */
function tiedAmount(found) {
  const raw = (found || []).slice(1).find(Boolean);
  if (!raw) return null;
  const digits = raw.replace(/[$,\s]/g, "");
  if (!digits || Number(digits) === 0) return null;
  const [whole, frac] = digits.split(".");
  const shown = `$${Number(whole).toLocaleString("en-US")}${frac && !/^0+$/.test(frac) ? `.${frac}` : ""}`;
  const plain = frac && !/^0+$/.test(frac) ? `${Number(whole)}.${frac}` : String(Number(whole));
  return { shown, plain };
}

/** A credit the lender already gave, with the amount tied to it. */
function givenCredit(sentence) {
  const said = sentence.replace(/\bcredit[\s-]*(?:reports?|scores?|cards?)\b/gi, "report");
  // A fee that "went from $900 to $1,200" in the same sentence says nothing about the credit.
  const aboutCredit = said.split(/,?\s+(?:and|but|because|so)\s+/i).filter((clause) => /\bcredit/i.test(clause) || /^(?:then |later )?(?:it|this|that|they)\b/i.test(clause) || !/\bfrom\s+\$/i.test(clause)).join(" and ");
  if (CREDIT_NOT_GIVEN.test(said) || CREDIT_ELSEWHERE.test(aboutCredit) || (/\bsellers?\b/i.test(said) && !/\blender\b/i.test(said))) return null;
  const amount = tiedAmount(said.match(GIVEN_CREDIT));
  return amount ? { ...amount, cure: FOR_THE_CURE.test(said) } : null;
}

/** A refund the lender already paid, with the amount tied to it. */
function givenRefund(sentence) {
  if (REFUND_NOT_PAID.test(sentence) || /\bsellers?\b/i.test(sentence)) return null;
  return tiedAmount(sentence.match(GIVEN_REFUND));
}

/**
 * Refuse a check that leaves out a credit or refund the visitor says the lender already gave. A model once checked
 * without that $300 credit and told the buyer they were still owed it.
 */
export function askForCredit(args) {
  const said = visitorMessages();
  if (!said.length) return;
  let credit = null;
  let refund = null;
  for (const message of said) {
    for (const sentence of message.split(/(?<=[.?!])\s+|\n+/)) {
      if (NOT_IN_HAND.test(sentence) && ABOUT_MONEY.test(sentence)) return;
      credit = givenCredit(sentence) || credit;
      refund = givenRefund(sentence) || refund;
    }
  }
  // A final credit of 0 or an estimated credit in the call is a credit that shrank: that is the refund itself, so it stays.
  const typed = [args?.lender_credit_final, args?.lender_credit_estimate, args?.cure_in_credit].some((value) => String(value ?? "").trim());
  if (credit && !typed) {
    throw new Error(`Nothing was checked: the visitor says the lender gave a credit of ${credit.shown}, and the call leaves it out. Call the tool again at once with lender_credit_final ${credit.plain}${credit.cure ? ` and cure_in_credit ${credit.plain}` : ""}.`);
  }
  // A model once typed the new credit as the estimated one too. Less the repayment, it then looked short by the same $300.
  if (credit && visitorAmount(args?.lender_credit_estimate) === Number(credit.plain)
    && !said.some((message) => /\b(?:estimate[ds]?|LE|promis\w*|original\w*|first|same|both)\b/i.test(message))) {
    throw new Error(`Nothing was checked: the visitor named no credit on the Loan Estimate. Call the tool again at once with lender_credit_estimate 0 and lender_credit_final ${credit.plain}${credit.cure ? ` and cure_in_credit ${credit.plain}` : ""}.`);
  }
  // The visitor says what the credit was for, so it repays the fee: a model once still opened with "you are owed $300".
  if (credit?.cure && !holdsCredit(args?.cure_in_credit) && visitorAmount(args?.lender_credit_final) === Number(credit.plain)) {
    throw new Error(`Nothing was checked: the visitor says the ${credit.shown} credit was given for the increase. Call the tool again at once with the same figures and cure_in_credit ${credit.plain}.`);
  }
  if (refund && !holdsCredit(args?.already_refunded)) {
    throw new Error(`Nothing was checked: the visitor says the lender gave a refund of ${refund.shown}, and the call leaves it out. Call the tool again at once with already_refunded ${refund.plain}.`);
  }
}

/** Whether the visitor named only a seller credit, so a typed lender credit is that seller credit. */
function sellerCreditOnly(args, text) {
  const lenderCreditGiven = holdsCredit(args?.lender_credit_estimate) || holdsCredit(args?.lender_credit_final);
  const withoutSeller = text.replace(SELLER_CREDIT, "seller");
  return lenderCreditGiven && !CREDIT_WORD.test(withoutSeller) && (withoutSeller !== text || SELLER_PAYS.test(text));
}

/**
 * Set aside a seller credit so the other fees are still checked, as withoutLenderPaid does for a lender-paid part.
 * A line named after the seller is taken out, and so is a lender credit when the only credit the visitor named is the seller's.
 *
 * :return: The arguments without the seller's part, and the sentence to add to the result, or "" when there is none.
 */
export function withoutSellerCredit(args) {
  const lines = Array.isArray(args?.lines) ? args.lines : [];
  const rest = lines.filter((line) => !/\bsellers?\b/i.test(line?.name || ""));
  const tookLines = rest.length !== lines.length;
  const said = visitorMessages();
  const text = said.join("\n");
  const tookCredit = said.length > 0 && sellerCreditOnly(args, text);
  if (!tookLines && !tookCredit) return { args, note: "" };
  let next = tookLines ? { ...args, lines: rest } : args;
  if (tookCredit) {
    const { lender_credit_estimate: _estimate, lender_credit_final: _final, ...others } = next;
    next = others;
  }
  // "Seller-paid title insurance" on the visitor's bill is that fee, and dropping it would hide a refund.
  const fee = (name) => NAMED_FEE.test(name) && !CREDIT_NAME.test(name);
  const leftLines = Array.isArray(next?.lines) ? next.lines : [];
  const wasFee = lines.some((line) => !rest.includes(line) && fee(line.name))
    || said.some((message) => message.split(/(?<=[.?!])\s+|\n+/).some((sentence) => SELLER_PAID_FEE.test(sentence) && fee(sentence)
      && !leftLines.some((line) => namedIn(line, sentence.toLowerCase()))));
  if (!wasFee && (leftLines.length || holdsCredit(next?.lender_credit_estimate) || holdsCredit(next?.lender_credit_final))) {
    return { args: next, note: SELLER_NOTE };
  }
  if (wasFee) {
    throw new Error(SELLER_FEE + (isTitleFee(text)
      ? " For a title or settlement fee, first ask who chose the company, unless they said." : ""));
  }
  throw new Error(SELLER_REFUSAL);
}

/**
 * Refuse a check that treats cash to close, or another total, as a fee or a lender credit.
 * The rest go by the visitor's own words, and do nothing with no document (tests).
 */
export function askWhichFees(args) {
  const lines = Array.isArray(args?.lines) ? args.lines : [];
  const said = visitorMessages();
  if (!said.length) return;
  const text = said.join("\n");
  const total = lines.find((line) => TOTAL_NAME.test(String(line?.name || "").replace(/\s+/g, " ").trim()));
  if (total) {
    throw new Error(`Nothing was checked: "${total.name}" is a total, not a fee. ${ASK_FEES}`);
  }
  const lenderCreditGiven = holdsCredit(args?.lender_credit_estimate) || holdsCredit(args?.lender_credit_final);
  const withoutSeller = text.replace(SELLER_CREDIT, "seller");
  if (lenderCreditGiven && !CREDIT_WORD.test(withoutSeller)) {
    throw new Error("Nothing was checked: the visitor named no lender credit. Cash to close is a total, not a fee or a credit. "
      + ASK_FEES);
  }
}

const LOAN_INSURANCE = /\bmortgage insurance\b|\b(?:uf)?mip\b|\bpmi\b|\b(?:funding|guarantee) fee\b/i;

const LOAN_SERVICE = /\b(?:appraisal|credit report|flood (?:cert\w*|determination|monitoring)|courier|underwriting|origination|processing|tax service|verification|rate[ -]lock|lock extension|discount points?)\b/i;

/** A model once filed a courier fee as optional, which has no limit, and missed a $300 refund. */
export function notOptional(args) {
  const wrong = (Array.isArray(args?.lines) ? args.lines : []).find((line) => line?.kind === "optional" && LOAN_SERVICE.test(line.name || "")
    && !/\b(?:hoa|association|seller)\b/i.test(line.name));
  // The visitor may say that this fee was their choice, in a sentence that names it.
  const chosen = (sentence) => /\boptional\b|(?:\bnot|n['’]t) requir/i.test(sentence.replace(/(?:\bnot|n['’]t) optional\b/gi, ""));
  if (!wrong || visitorMessages().some((message) => message.toLowerCase().split(/(?<=[.?!])\s+|\n+/)
    .some((sentence) => namedIn(wrong, sentence) && chosen(sentence)))) return;
  throw new Error(`Nothing was checked: "${wrong.name}" is part of getting the loan, not an optional service. Call the tool again at once with kind lender if the lender charges it for its own work, or kind no_shop if another company does it.`);
}

const PEST_INSPECTION = /\b(?:termites?|pests?|wood[- ]destroying|wd[io])\b/i;
// A state abbreviation is not a VA loan: "Richmond, VA" and words that only contain va stay out.
const VA_LOAN = /\bVA[ -](?:home |purchase |mortgage )?(?:loan|mortgage|refi\w*|funding fee)\b|\b(?:loan|mortgage) is (?:a |through (?:the )?)?VA\b|\bveterans?(?:['’]s?)? (?:affairs )?(?:home )?(?:loan|mortgage)\b/i;

/**
 * A VA lender often requires a termite inspection, so filing it as optional can skip a limit. Ask once who required it.
 * It asks only when the newest message is the first to give this fee's amounts, so nobody is asked twice.
 */
export function askWhoRequired(args) {
  const line = (Array.isArray(args?.lines) ? args.lines : []).find((item) => item?.kind === "optional" && PEST_INSPECTION.test(item.name || ""));
  const said = visitorMessages();
  const about = said.filter((message) => PEST_INSPECTION.test(message));
  if (!line || !AMOUNT.test(said.at(-1) || "") || !said.some((message) => VA_LOAN.test(message))) return;
  if (about.at(-1) !== said.at(-1) || about.slice(0, -1).some((message) => AMOUNT.test(message))) return;
  if (about.some((message) => WHO_CHOSE.test(message) || /\boptional\b/i.test(message))) return;
  throw new Error("Nothing was checked: the visitor has not said who required the inspection. Do not guess or give a result. Ask them now: "
    + `for "${line.name}", did the lender require the inspection and, if so, could you choose the company? `
    + "Then call the tool: required with no choice is kind no_shop, picked from the lender's list is listed, found their own company is own_choice, not required is optional.");
}

/** The mortgage broker's fee has a zero limit. Filed as the visitor's own choice, a rise would look allowed. */
export function notOwnBroker(args) {
  const wrong = (Array.isArray(args?.lines) ? args.lines : []).find((line) => isMortgageBrokerFee(line) && !["affiliate", "lender", "no_shop"].includes(line.kind));
  if (wrong) throw new Error(`Nothing was checked: "${wrong.name}" is the mortgage broker's fee. Call the tool again at once with kind affiliate for it.`);
}

const THE_ESTIMATE = "(?:the|my|our|any|either) (?:\\w+ ){0,2}(?:estimate|LE)\\b";
const ON_ESTIMATE = `(?:on|in) ${THE_ESTIMATE}`;
// "Did not change from the estimate" and "no increase on the estimate" are about a fee that was there.
const GAP_WORDS = "(?:(?!chang|increas|differ|went|mov)[^.?!,;]){0,25}";
const NEW_FEE = new RegExp(`(?:\\b(?:no|not|never|nowhere|missing|absent)|n['’]?t)\\b${GAP_WORDS}\\b${ON_ESTIMATE}`
  + `|\\b(?:missing|absent) from ${THE_ESTIMATE}|\\bleft\\b[^.?!,;]{0,50}\\b(?:off|out of) ${THE_ESTIMATE}`
  + "|\\b(?:never|not|(?:did|have|had)n['’]?t) (?:saw|seen?|heard? (?:of|about)|told (?:me|us) about|show(?:ed|n)? up|appear(?:ed)?)\\b[^.?!,;]{0,25}\\b(?:before|until (?:now|today|closing|the closing disclosure))\\b"
  + "|\\bnever (?:saw|seen|heard of) (?:it|this|that)(?: (?:fee|charge))?\\s*(?:[.!,;]|$)|(?<!\\bnot an? |n['’]?t an? )\\b(?:brand[ -])?new (?:fee|charge)\\b|\\bout of nowhere\\b", "i");
// Counts only in words that name the fee: "our house is brand new" is not about one.
const IS_NEW = /(?<!\b(?:not|never) )\b(?:is|was) (?:brand[ -])?new\b(?! (?!and\b|but\b)\w)/i;
const ON_BOTH = new RegExp(`\\b(?:on both|same (?:amount|on|as)|(?<!\\b(?:not|never)\\s)(?:was|is|it['’]s) (?:also )?${ON_ESTIMATE})`, "i");

/**
 * A fee the visitor never saw before has an estimate of 0. A model once sent its final amount as the estimate too, and
 * told a buyer that nothing was owed on a new $350 fee. What the visitor said last about the fee counts.
 */
export function notSameAsNew(args) {
  const lines = (Array.isArray(args?.lines) ? args.lines : []);
  const isNew = new Map();
  for (const message of visitorMessages()) {
    let before = lines;
    for (const sentence of message.split(/(?<=[.?!;])\s+|\n+|,?\s+(?:and|but|while)\s+(?=(?:the|my|our|an?)\b)/i)) {
      const named = lines.filter((line) => namedIn(line, sentence.toLowerCase().replace(/\bloan estimate/g, "estimate")));
      const about = named.length ? named : lines.length === 1 ? lines : before;
      if (NEW_FEE.test(sentence) || (named.length && IS_NEW.test(sentence))) about.forEach((line) => isNew.set(line, true));
      else if (ON_BOTH.test(sentence)) about.forEach((line) => isNew.set(line, false));
      before = named.length ? named : before === lines ? [] : before;
    }
  }
  const wrong = lines.find((line) => isNew.get(line) && visitorAmount(line.final) > 0
    && (visitorAmount(line.estimate) === visitorAmount(line.final) || Number.isNaN(visitorAmount(line.estimate))));
  if (wrong) throw new Error(`Nothing was checked: the visitor says "${wrong.name}" was not there before, so its estimate is 0. Call the tool again at once with estimate 0 for it.`);
}

/** Only property insurance has no limit. A model once filed upfront mortgage insurance with it, and missed a $500 refund. */
export function notPrepaid(args) {
  const wrong = (Array.isArray(args?.lines) ? args.lines : []).find((line) => LOAN_INSURANCE.test(line?.name || "")
    && !/escrow|month/i.test(line.name) && ["prepaid", "optional", "own_choice"].includes(line.kind));
  if (wrong) throw new Error(`Nothing was checked: "${wrong.name}" is a required service the buyer could not shop for. Call the tool again at once with kind no_shop for it.`);
}

// Comment 37(g)(1)-1 and -3: a government charge based on the price or the loan amount is a transfer tax, which may not rise.
const LOAN_TAX = /\b(?:transfer|mortgage|deed|registration|recordation|recording|intangibles?|stamp|documentary)(?: (?:registration|recording|recordation|stamp|privilege))? tax(?:es)?\b|\b(?:doc(?:umentary)?|revenue|tax) stamps?\b/i;

/** A model once said that a mortgage registration tax has no limit. */
export function notUnlimitedTax(args) {
  const wrong = (Array.isArray(args?.lines) ? args.lines : []).find((line) => LOAN_TAX.test(line?.name || "")
    && !/\b(?:services?|certificate|credit|and)\b|[&\/]/i.test(line.name) && line.kind !== "transfer_tax");
  if (wrong) throw new Error(`Nothing was checked: "${wrong.name}" is a tax on the sale or the loan. It may not rise at all. Call the tool again at once with kind transfer_tax for it.`);
}

const RECORDING_FEE = /\b(?:recording|recordation)\b/i;
const OTHER_RECORDING = /\b(?:tax(?:es)?|stamps?|services?)\b|e-?recording|electronic recording/i;

/** A model once filed a county recording fee as a service with no allowed rise, and claimed a $60 refund. */
export function notRecording(args) {
  const wrong = (Array.isArray(args?.lines) ? args.lines : []).find((line) => RECORDING_FEE.test(line?.name || "")
    && !OTHER_RECORDING.test(line.name) && line.kind !== "recording");
  if (wrong) throw new Error(`Nothing was checked: "${wrong.name}" is what the county charges, which counts in the 10% group. Call the tool again at once with kind recording for it.`);
}

const OTHER_LOAN = "(?:helocs?|home equity lines?|reverse mortgages?|hecm)";
const LOAN_TYPE = new RegExp(`\\b(?:${OTHER_LOAN}|home equity loan|purchase loan|first mortgage|conventional|fha|va loan|usda loan|refinanc\\w*)\\b`, "i");
// Another loan than the one being closed: denied, old, or paid off by it. "Refinancing into a HELOC" is the loan itself.
const LOAN_ASIDE = new RegExp(`(?:\\b(?:not|no|old|existing|never)|n['’]t)\\s+(?:(?:get(?:ting)?|hav(?:e|ing)|tak(?:e|ing)|open(?:ing)?|out|an?|another|new|my|our|the)\\s+){0,4}${OTHER_LOAN}\\b`
  + `|\\b(?:pay(?:s|ing)?\\s+off|paid\\s+off|pay-?off(?:\\s+of)?|replac\\w+|subordinat\\w+|refinanc\\w*(?:\\s+out\\s+of)?)\\s+(?:(?:an?|my|our|the|this|old|existing|first|mortgage|loan|and)\\s+){0,5}${OTHER_LOAN}\\b(?!\\s+(?:fees?|costs?|closing|appraisal|application|origination))`
  + `|\\bpay(?:s|ing)?\\s+(?:my|our|the|an?)\\s+${OTHER_LOAN}\\s+off\\b|\\b${OTHER_LOAN}\\s+(?:(?:is|was|gets?|getting|will|be|being)\\s+){0,3}(?:paid\\s+off|pay-?off)\\b`, "i");

const NEW_OTHER_LOAN = new RegExp(`(?<!\\b(?:not|never)\\s|n['’]t\\s)\\b(?:into|get|getting|opening|taking\\s+out)\\s+(?:(?:an?|another|new)\\s+){1,2}${OTHER_LOAN}\\b`, "i");

/** What the last sentence that names a loan type says: "own" for the visitor's own HELOC or reverse mortgage, "aside" for one this loan only pays off. */
export function otherLoan() {
  const last = visitorMessages().flatMap((message) => message.split(/(?<=[.?!])\s+|\n+/)).filter((sentence) => LOAN_TYPE.test(sentence)).at(-1) || "";
  if (!new RegExp(`\\b${OTHER_LOAN}\\b`, "i").test(last)) return "";
  return LOAN_ASIDE.test(last) && !NEW_OTHER_LOAN.test(last) ? "aside" : "own";
}

const DEAL_KINDS = Object.freeze({
  cash: /\bcash (?:purchase|buyer)\b|\b(?:buy|bought|purchas|pay|paid)\w*\b(?:[^.?!,]|,(?=\d)){0,25}\b(?:house|home|property|condo|place)\s+(?:in|with|all)\s+cash\b|\b(?:pay(?:ing)?|paid) all cash\b|\b(?:pay(?:ing)?|paid) cash for (?:(?:the|an?|my|our|this) )?(?:house|home|property|condo|place)\b/i,
  business: /\b(?:business|commercial)(?:[- ]purpose)? (?:loan|mortgage|property|building)\b/i,
  rental: /\b(?:rental|investment) (?:property|home|house|condo|unit|loan)\b|\brental\b(?=[.,;!?]|$)|\bdscr loan\b|\brent(?:ing)? (?:it|(?:the|this) (?:house|home|condo|property|place)) out\b/i,
  mobile: /\b(?:no land|without (?:the |any )?land|(?:in|home|trailer) (?:a )?park|(?:rented|leased) (?:lot|land))\b/i,
});
// Buying a rental building with three or more homes is business credit, lived in or not: comment 3(a)-5.
const BIG_BUILDING = /\b(?:triplex|fourplex|quadplex|(?:three|four|five|six|seven|eight|nine|ten|[3-9]|[1-9]\d)[- ](?:unit|family))\b/i;
const MOBILE_HOME = /\b(?:mobile|manufactured|trailer) home\b/i;
const DENIED_BEFORE = /(?:\b(?:not|no|never)|n['’]t)(?:\s+(?:an?|the|my|our|for|in|really|be|being|going|to|buying|purchasing|paying|get(?:ting)?|hav(?:e|ing)|tak(?:e|ing)|out|refinanc\w*|want(?:ing)?)){0,4}\s*$/i;
// A rental they sell or live in now is not the home this loan is for.
const ASIDE_BEFORE = /\b(?:sell(?:ing)?|sold|moving out of|(?<!\bwill |['’]ll )(?:live|living) in)(?:\s+(?:my|our|the|an?))?\s*$/i;
const LIVE_IN = /\b(?:(?:I|we)(?:['’]ll| will)|(?:going|plan|planning|want) to)(?: also)? (?:live|move|stay|occupy)\b|\b(?:I|we) (?:also )?live (?:there|here|in it)\b|\b(?:my|our) (?:primary|main) (?:home|house|residence)\b|\b(?:more|longer) than (?:14|fourteen) days\b/i;

/** Whether the visitor says they will live in the home, for more than the 14 days a year that make it their own. */
function livesIn(message) {
  const found = message.match(LIVE_IN);
  const days = message.match(/\b(?:live|stay|occupy|there|here)\b[^.?!;]{0,40}?(?<!\bin )\b(\d+|fourteen) days\b(?! ago)/i);
  const few = days && !(Number(days[1]) > 14) && !/\b(?:more|longer) than (?:14|fourteen) days\b/i.test(message);
  const denied = /(?:\b(?:not?|never)|n['’]t)\b[^.?!,;]{0,25}\b(?:more|longer) than (?:14|fourteen) days\b/i.test(message);
  return Boolean(found) && !few && !denied && !DENIED_BEFORE.test(message.slice(0, found.index));
}

/** The deal the visitor is left with after a message: a key of DEAL_KINDS, or "" for a loan the limits cover. */
function dealAfter(known, message, index, messages) {
  let kind = known;
  for (const [key, pattern] of Object.entries(DEAL_KINDS)) {
    if (key === "mobile" && !messages.slice(0, index + 1).some((text) => MOBILE_HOME.test(text))) continue;
    let named = false;
    let denied = false;
    for (const found of message.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))) {
      const before = message.slice(0, found.index);
      if (DENIED_BEFORE.test(before)) denied = true;
      else if (!ASIDE_BEFORE.test(before)) named = true;
    }
    if (named) kind = key;
    else if (denied && kind === key) kind = "";
  }
  const building = message.match(BIG_BUILDING);
  if (building && /\b(?:buy|bought|purchas)/i.test(message) && !/\brefinanc/i.test(message)
    && !ASIDE_BEFORE.test(message.slice(0, building.index)) && !DENIED_BEFORE.test(message.slice(0, building.index)) && !/\b(?:condo|unit|apartment) in an? $/i.test(message.slice(0, building.index))) return "business";
  if (kind === "rental" && livesIn(message)) return "";
  // A rental or mobile home can have a mortgage; a cash purchase cannot.
  const loan = message.match(/\b(?:have|got|getting|taking) a (?:home loan|mortgage|loan)\b/i);
  if (kind === "cash" && kind === known && loan && !DENIED_BEFORE.test(message.slice(0, loan.index))) return "";
  return kind;
}

/** Whether the visitor's own deal is a cash purchase, a business or rental loan, or a mobile home without land. */
export function otherDeal() {
  return visitorMessages().reduce(dealAfter, "") !== "";
}

// Words that say there is an earlier amount to compare with. "From my lender" and "more than allowed" do not.
const COMPARED = /\bestimat|\bLE\b|\boriginal|\bprevious|\bbefore it was\b|\b(?:went|rose|jumped|gone|changed|increased|raised|up) (?:up |by |from |to )|\b(?:went|rose|jumped|increased|doubled|tripled)\b|\b(?:higher|lower|more|less) (?:on|than) (?:the|my|our|they|what)\b|(?:\bnot|n['’]?t|\bnever) (?:\w+ )?(?:listed|shown|mentioned|there|on)\b|\bnew (?:fee|charge|line)\b/i;
// A price or loan amount said in passing is not a second deposit.
const DEPOSIT_AMOUNT = /(?:\$\s*\d[\d,]*(?:\.\d+)?|(?<![\w$.,/-])(?:\d{1,3}(?:,\d{3})+|\d{3,6}))(?![\d,]*\s*(?:house|home|condo|loan|mortgage|purchase|price))/gi;

/** One escrow deposit with nothing to compare it with: the cushion rule, not "within the limits". */
function escrowDepositAlone(args) {
  const said = visitorMessages().slice(-2);
  const newest = said.at(-1) || "";
  const lines = Array.isArray(args?.lines) ? args.lines : [];
  return lines.length === 1 && lines[0]?.kind === "prepaid" && /\b(?:escrow|impound)\b(?! (?:fees?|compan\w+|agents?|officers?)\b)/i.test(newest)
    && /\b(?:too (?:much|high|big)|allowed|legal|normal|right|ok(?:ay)?|fair|reasonable|limit)\b/i.test(newest)
    && !COMPARED.test(said.join("\n")) && (newest.match(DEPOSIT_AMOUNT) || []).length === 1
    && !(said.length > 1 && /\b(?:escrow|impound)\b/i.test(said[0]) && AMOUNT.test(said[0]));
}

const SAMPLE_WORD = /\bsyn\b|\bdemo|\bsample|(?<!\bin (?:(?:my|our|this|that|any|the|either) )?|\b(?:that|this|it)(?:['’]s| is) (?:not )?the |\b(?:just in|my|our|worst|best) )\bcases?\b/i;

const OWN_CLOSING = /\b(?:my|mine|our|ours)\b|\bowe(?:s)?\s+(?:me|us)\b/i;

/** A model once read a made-up case for a visitor's own bill and told them they were owed its $615. */
export function notSampleCase() {
  const said = visitorMessages();
  const about = said.reduce((known, message) => {
    if (SAMPLE_WORD.test(message)) return "sample";
    if (AMOUNT.test(message) && (!known || /\b(?:my|mine|our|ours)\b/i.test(message))) return "own";
    // While no message has named a sample case, words about the visitor's own closing count even with no amount.
    if (known !== "sample" && OWN_CLOSING.test(message)) return "own";
    return known;
  }, "");
  if (about !== "own") return;
  const next = said.some((message) => AMOUNT.test(message))
    ? "Call website_check_closing_bill with the amounts they already gave."
    : "If they ask about a rule or a form, call website_explain_closing_rule. Else ask which fees rose, with the estimated and final amount of each.";
  throw new Error(`Nothing was read: the visitor asked about their own closing, and the sample cases are made up. ${next}`);
}

/** Dollar text from the visitor, as a number; blank or junk is NaN. */
function visitorAmount(value) {
  return Number(String(value ?? "").replace(/[$,\s]/g, "") || NaN);
}

/** How far a visitor's final is above the estimate, in cents. */
function visitorRise(line) {
  return Math.round((visitorAmount(line?.final) - visitorAmount(line?.estimate)) * 100);
}

/**
 * Add why a fee without a limit is within the rules, and by how much it rose: a model once put one down to the 10% group,
 * and a rise it worked out itself is marked as not to be relied on.
 */
export function withNoLimitReason(result, args) {
  if (!Array.isArray(result?.reasons)) return result;
  const why = (Array.isArray(args?.lines) ? args.lines : []).flatMap((line) => {
    const rise = visitorRise(line);
    const name = line?.name || "This fee";
    if (line?.kind === "own_choice") {
      return `${name}${rise > 0 ? ` rose ${money(rise)}. It` : ""} has no limit, because the visitor found this company themselves. It is not in the 10% group.`;
    }
    if (line?.kind === "optional" && visitorAmount(line.estimate) === 0 && visitorAmount(line.final) > 0 && !LOAN_INSURANCE.test(name)) {
      return `${name} was not on the estimate. It was treated as a service the lender did not require, and those have no fixed limit. If the lender required it, say so: then it may not be added like this, and it is checked again.`;
    }
    // One left off the estimate, and mortgage insurance paid ahead, are questions for the lender, not costs without a limit.
    if (!["prepaid", "property_tax", "optional"].includes(line?.kind) || !(rise > 0 && visitorAmount(line.estimate) > 0) || LOAN_INSURANCE.test(name)) return [];
    return `${name} rose ${money(rise)}. This kind of cost has no fixed limit. The visitor can ask the lender why it rose.`;
  });
  return why.length ? { ...result, reasons: [...result.reasons, ...why] } : result;
}

/**
 * Name the rise on a recording fee or a listed company, and why it is in the 10% group: a model once called a recording
 * fee one the buyer could shop for, and a rise it worked out itself is marked as not to be relied on.
 */
export function withTenPercentReason(result, args) {
  if (!Array.isArray(result?.reasons)) return result;
  const why = (Array.isArray(args?.lines) ? args.lines : []).flatMap((line) => {
    if (line?.kind !== "recording" && line?.kind !== "listed") return [];
    const rise = visitorRise(line);
    if (!(rise > 0 && visitorAmount(line.estimate) > 0)) return [];
    const name = line?.name || "This fee";
    const group = line.kind === "recording"
      ? " Recording fees are in the 10% group by rule; the buyer does not shop for them."
      : " It is in the 10% group because the buyer used an independent company from the lender's list.";
    return `${name} rose ${money(rise)}.${group}`;
  });
  return why.length ? { ...result, reasons: [...result.reasons, ...why] } : result;
}

/**
 * When a transfer tax rose, say that who pays it depends on the state and the contract: a rise on the buyer's side of the
 * bill is not always the buyer's cost.
 */
export function withTransferTaxReason(result, args) {
  if (!Array.isArray(result?.reasons)) return result;
  const rose = (Array.isArray(args?.lines) ? args.lines : []).some((line) => line?.kind === "transfer_tax" && visitorRise(line) > 0);
  if (!rose) return result;
  return { ...result, reasons: [...result.reasons,
    "Who pays the transfer tax, buyer or seller, depends on the state and the purchase contract. If the contract says the seller pays it, ask the lender and the settlement agent why it is on your side of the bill."] };
}

/** When the 10% group is within its limit, name the room left so the chat can quote it. */
export function withRoomLeftReason(result) {
  const group = result?.ten_percent_group;
  if (!group || group.over_minor || !Array.isArray(result?.reasons)) return result;
  const total = toMinor(group.final_total);
  const limit = toMinor(group.limit);
  if (!Number.isSafeInteger(total) || !Number.isSafeInteger(limit) || total > limit) return result;
  const fees = Array.isArray(group.fees) ? group.fees.join(", ") : "";
  return { ...result, reasons: [...result.reasons,
    `The fees that may rise 10% together (${fees}) total ${money(total)}, ${money(limit - total)} below the ${money(limit)} limit.`] };
}

const CLASSIC_REVISION = "(?:chang(?:ed|es?) (?:of |in )?circumstances?|(?:revised|new|updated|second) (?:(?:loan )?estimates?|LE\\b)|rate[ -]lock|lock(?:ed|ing)?(?: in)? (?:\\S+ ){0,2}rate\\b|rate (?:is|was|got|has been) locked|(?:estimate|LE) (?:had |has |was |is )?expired|expired (?:(?:loan )?estimate|LE\\b))";
// A later Loan Estimate from the same lender can reset the limit. Estimates from different lenders, or only one, cannot.
const LATER_ESTIMATE = "(?:(?:two|2|both|three) (?:loan estimates|LEs\\b)|(?:another|corrected|2nd|latest) (?:loan estimates?|LE\\b)|re-?issued (?:the|my|our|a) (?:loan estimate|LE\\b))";
const REVISION = `(?:${CLASSIC_REVISION}|${LATER_ESTIMATE})`;
const OTHER_ESTIMATES = /\b(?:different|separate|other|another|second|two|three|both|several|2|3) (?:lenders?|banks?|credit unions?|brokers?)\b/i;
const SECOND_ONE_SAID = /\bthe second one said\b/i;
const NAMED_LES = /\b(?:loan estimates|LEs)\b/i;
// A low value is new information: 12 CFR 1026.19(e)(3)(iv)(A) or (B). A low fee on the estimate is not that.
const LOW_APPRAISAL = "(?:appraisal came (?:back|in)(?: too)? low|(?:house|home|property) appraised low|appraised for less|low appraisal|second appraisal|another appraisal|needed a new appraisal)";
const LENDER_TAIL = `\\b${LOW_APPRAISAL}|\\b(?:lender|bank|loan officer|broker)\\b[^.?!]{0,30}\\b(?:says?|said|told|claims?|claimed)\\b(?:(?!\\b(?:so|and|but) I\\b).)*\\b(?:because|due to)\\b`;
const CLASSIC_LENDER_REASON = new RegExp(`\\b${CLASSIC_REVISION}|${LENDER_TAIL}`, "i");
const LENDER_REASON = new RegExp(`\\b${REVISION}|${LENDER_TAIL}`, "i");
// Only the denied phrase is taken out: "never told me why, but sent a revised estimate" is still a revision, and so is one that came late.
const DENIED_REASON = new RegExp(`\\b(?:no|without|not|never|\\w+n['’]t)(?: been)?(?: (?:sen[dt]|g[ai]ve|given|g[eo]t|gotten|receive[d]?|ha[dv]e?|s[ae]w|seen?|issued?|provided?))?(?: (?:me|us))?(?: (?:an?|any|the|my|our))? ${REVISION}(?! until\\b)`, "gi");
const LENDER_REASON_NOTE = "The lender's reason and any revised Loan Estimate were not checked here, so this does not say whether the change was allowed. If it was, and the revised estimate was sent in time, usually within 3 business days of the lender learning of it or locking the rate, the limit counts from the revised amount and there may be no refund. Ask the lender what changed, when it learned of it, and for a copy of the revised estimate.";
// 12 CFR 1026.19(e)(3)(iv)(C): a change the buyer asked for can reset the limit if a revised estimate was sent in time.
// The buyer has to be the one acting, on the loan or the closing date: "I see the fee increased at closing" is not such a change.
const LOAN_TERM = "(?<!\\b(?:why|how|about|cop(?:y|ies)|estimate|reason|help|nothing|lenders|debt|confirm\\w*|verif\\w*)\\b[^.?!]{0,25})(?:\\b(?<!(?:tax|insurance) )rate\\b(?![ -](?:sheet|quote|lock))"
  + "|\\bloan (?:amount|size|term|type|program)\\b|\\b(?:bigger|larger|smaller|different|shorter|longer|FHA|VA|USDA|conventional|jumbo|fixed|adjustable) (?:loan|mortgage)\\b(?! estimate)"
  + "|\\bdown ?payment\\b|\\b(?:10|15|20|25|30|40|fifteen|twenty|thirty)[- ]year\\b|\\bclosing date\\b)";
const CHANGE = "(?:lower|raise|increase|reduce|change|switch|buy down)";
const MOVE_CLOSING = "(?:close (?:later|earlier|sooner)|(?:delay|move|move up|postpone|reschedule|push|push back) (?:the |our |my )?closing\\b(?! (?:walk|call|meeting|appointment)))";
const BUYER_CHANGE = new RegExp("(?<!(?:\\b(?:should|could|would|can|if|did|have|nor)|n['’]t think) )\\b(?:(?:I|we)(?:['’](?:ve|d))?|(?:my|our) (?:husband|wife|spouse|partner))(?: (?:have|had|just|then|also|later|both|actually|already|recently))* "
  + `(?:(?:(?:asked(?: [^.?!,]{1,25})? for|requested|opted for|lowered|raised|increased|decreased|reduced|changed|adjusted|moved|switched(?: to| from)?|bought down|(?:decided|asked(?: [^.?!,]{1,25})?|wanted|chose) to ${CHANGE})\\b[^.?!,;]{0,25}?|(?:wanted|chose|took|picked) an? (?:lower|higher|different|shorter|longer) (?:interest )?)${LOAN_TERM}`
  + `|borrowed more\\b(?! from)|(?:put|decided to put) (?:more|less) (?:money )?down\\b|(?:decided|asked(?: [^.?!,]{1,25})?|wanted|chose) to ${MOVE_CLOSING})`
  + "|(?<!(?:\\bnot|\\bnever|n['’]t)\\b[^.?!]{0,40})\\b(?:changed|lowered|raised|increased|reduced|moved|delayed|postponed)\\b[^.?!]{0,30}\\bat (?:my|our) request\\b", "i");
const BUYER_CHANGE_NOTE = "A change you asked for, such as a lower rate or a different loan amount, can raise the limit for the fees it raised. It counts only if the lender sent you the revised figures in time, usually within 3 business days of learning what you wanted changed, on a revised Loan Estimate or, close to closing, on the Closing Disclosure. Other fees keep their old limit. Ask the lender which fees your change raised and for a copy of the revised figures.";

/**
 * When the visitor cites a lender reason, a revised Loan Estimate, or a change they asked for, a possible refund
 * is only that if the change was not allowed or not sent on time. The check cannot judge the reason, so the answer
 * says so. Does nothing with no document, like its neighbours.
 */
export function withLenderReason(result) {
  if (!(result?.owed_minor > 0) || typeof result?.answer !== "string" || !Array.isArray(result?.reasons)) return result;
  const said = visitorMessages();
  if (!said.length) return result;
  const named = said.some((message) => {
    const skipLater = OTHER_ESTIMATES.test(message);
    const reason = skipLater ? CLASSIC_LENDER_REASON : LENDER_REASON;
    if (message.split(/(?<=[.?!])\s+|\n+/).some((sentence) => reason.test(sentence.replace(DENIED_REASON, "")))) return true;
    if (skipLater) return false;
    const kept = message.replace(DENIED_REASON, "");
    return SECOND_ONE_SAID.test(kept) && NAMED_LES.test(kept);
  });
  const asked = said.some((message) => message.split(/(?<=[.?!])\s+|\n+/).some((sentence) => BUYER_CHANGE.test(sentence)));
  if (!named && !asked) return result;
  const rest = result.answer.replace(/^.*?[.?!](?:\s+|$)/, "");
  const lead = named
    ? `Possible refund of ${money(result.owed_minor)} if the lender's change was not allowed or not sent on time.`
    : `Possible refund of ${money(result.owed_minor)}, unless a change you asked for raised these fees and the lender sent revised figures in time.`;
  return { ...result, answer: lead + (rest ? ` ${rest}` : ""),
    reasons: [...result.reasons, ...(named ? [LENDER_REASON_NOTE] : []), ...(asked ? [BUYER_CHANGE_NOTE] : [])] };
}

/**
 * A lender credit that grew may be the lender's repair of the very overcharge found. A model once insisted that $300 was
 * still owed beside a new $300 credit. The check cannot tell, so the answer says what to look for.
 */
export function withCreditReason(result, args) {
  if (!(result?.owed_minor > 0) || typeof result?.answer !== "string" || !Array.isArray(result?.reasons) || holdsCredit(args?.cure_in_credit)) return result;
  const amount = (value) => Math.abs(toMinor(String(value ?? "").replace(/^[−-]/, "") || "0"));
  const grew = amount(args?.lender_credit_final) - amount(args?.lender_credit_estimate);
  if (!(grew > 0)) return result;
  const rest = result.answer.replace(/^.*?[.?!](?:\s+|$)/, "");
  return { ...result, answer: `Possible refund of ${money(result.owed_minor)}, ${grew < result.owed_minor
    ? `less any part of the added lender credit of ${money(grew)} that was given to repay it.`
    : `unless the added lender credit of ${money(grew)} was given to repay it.`}${rest ? ` ${rest}` : ""}`,
    reasons: [...result.reasons, `The lender credit grew by ${money(grew)}. Look beside Lender Credits in Section J, on page 2 of the Closing Disclosure, for words that say the credit is for costs above the legal limit. That part already repays an overcharge. If nothing says so, ask the lender what the credit is for.`] };
}

// 12 CFR 1026.19(e)(3)(iv)(D): when the rate was not locked when the Loan Estimate was given, points, lender credits
// and other charges that depend on the rate may change once it is locked, if revised figures were sent in time.
const NOT_LOCKED = "(?:\\b(?:never|not)|n['’]t|\\b(?:was|is|did|had|has|have)nt)(?: (?:yet|been|even|actually))*";
const RATE_UNLOCKED = new RegExp(`\\brate\\b[^.?!,;]{0,12}${NOT_LOCKED} locked\\b(?! at\\b)`
  + `|\\b(?:I|we|they|lender|bank|broker|loan officer)\\b[^.?!,;]{0,16}${NOT_LOCKED} lock(?:ed)?(?: in)?(?: yet)?(?: (?:the|my|our|a) (?:interest |mortgage )?rate\\b| it\\b| until\\b| when\\b|[.,;!]|$)`
  + "|\\brate (?:was |is |got )?(?:still )?(?:floating|floated|unlocked)\\b"
  + "|(?<!\\b(?:not|never)\\s)(?<!n['’]?t\\s)\\bfloat(?:ed|ing) (?:(?:the|my|our) )?(?:interest )?rate\\b|\\bunlocked (?:interest )?rate\\b"
  + "|\\blocked(?: in)? (?:the|my|our) (?:interest |mortgage )?rate\\b[^.?!]{0,40}after\\b[^.?!]{0,25}\\b(?:(?:loan )?estimate|LE)\\b"
  + "|\\blocked(?: it)?(?: in)? (?:(?:an?|\\w+) (?:day|week|month)s? )?after (?:(?:the|my|our|getting|we got|I got) ){0,2}(?:(?:loan )?estimate|LE)\\b"
  + "|\\brate[ -]lock\\s*:\\s*no\\b|\\bno rate[ -]lock\\b(?! (?:extension|fee))"
  + "|\\b(?:did not|didn['’]?t|never|had not|hadn['’]?t) have (?:a )?rate[ -]lock\\b", "i");
const UNLOCKED_NOTE = "If your rate was not locked when you got the Loan Estimate, points and lender credits may change when it is locked. The lender must send the revised figures, on a revised Loan Estimate or, close to closing, on the Closing Disclosure, within 3 business days of the lock. Ask for the lock date and the revised figures. Fees that do not depend on the rate keep their old limit.";

/**
 * When the visitor says the rate was not locked, a rise in points or a short lender credit may be the lock itself.
 * The check cannot see the lock date, so the answer says so. If a neighbour already changed the lead, that lead stays.
 * Does nothing with no document, like its neighbours.
 */
export function withUnlockedReason(result, args) {
  if (!(result?.owed_minor > 0) || typeof result?.answer !== "string" || !Array.isArray(result?.reasons)) return result;
  const said = visitorMessages();
  if (!said.length) return result;
  const unlocked = said.some((message) => message.split(/(?<=[.?!])\s+|\n+/).some((sentence) => RATE_UNLOCKED.test(sentence)));
  if (!unlocked) return result;
  const lines = Array.isArray(args?.lines) ? args.lines : [];
  const pointsRise = lines.reduce((sum, line) => /\bpoints?\b/i.test(line?.name || "") && visitorRise(line) > 0
    ? sum + visitorRise(line) : sum, 0);
  const shortfall = result.lender_credit_shortfall_minor > 0 ? result.lender_credit_shortfall_minor : 0;
  if (!pointsRise && !shortfall) return result;
  const reasons = result.reasons.includes(UNLOCKED_NOTE) ? result.reasons : [...result.reasons, UNLOCKED_NOTE];
  const first = (result.answer.match(/^.*?[.?!](?:\s+|$)/) || [result.answer])[0].trim();
  if (first !== `Possible refund of ${money(result.owed_minor)}.`) {
    return reasons === result.reasons ? result : { ...result, reasons };
  }
  const rest = result.answer.replace(/^.*?[.?!](?:\s+|$)/, "");
  const only = result.owed_minor === pointsRise + shortfall;
  const lead = only
    ? `Possible refund of ${money(result.owed_minor)}, unless your rate was locked after the Loan Estimate and the lender sent revised figures in time.`
    : `Possible refund of ${money(result.owed_minor)}. The part for points or the lender credit may not be owed if your rate was locked after the Loan Estimate and the lender sent revised figures in time.`;
  return { ...result, answer: lead + (rest ? ` ${rest}` : ""), reasons };
}

const SIGNING = /\b(?:sign(?:ed|ing)?|clos(?:e|es|ed|ing) (?:today|tomorrow|tonight|on|this|next|in|soon|already|yesterday|last)|already closed)\b/i;
const SIGNING_NOTE = "Signing first does not stop a refund. The lender can still put an overcharge right within 60 days after closing, and after that you can still ask in writing. It is simplest to ask before closing.";
const LATE_NOTE = "The 60 days in which a lender can put an overcharge right by itself have passed. You can still ask for the money in writing and complain to the Consumer Financial Protection Bureau at consumerfinance.gov/complaint. Time limits for a legal claim can be as short as one year from closing, so ask a lawyer soon if the amount matters to you.";
const NO_LETTER = "There is no letter to send, because these figures show nothing still owed.";
const RENAMED_KINDS = new Set(["lender", "affiliate", "no_shop"]);
/** A fee name in lower case, with "fee" once. */
function feeLabel(name) {
  const said = String(name || "this fee").trim().toLowerCase().replace(/\s+/g, " ");
  return /\bfees?\b/.test(said) ? said : `${said} fee`;
}

/** Whether the visitor typed a zero, not a blank. */
function typedZero(value) {
  return String(value ?? "").trim() !== "" && visitorAmount(value) === 0;
}

/** Whether an estimate is zero or was left blank. */
function blankOrZero(value) {
  return !String(value ?? "").trim() || visitorAmount(value) === 0;
}

/** The dropped fee and the new fee whose amounts are closest, if both may not rise freely. */
function renamedPair(lines) {
  const dropped = lines.filter((line) => RENAMED_KINDS.has(line?.kind) && visitorAmount(line.estimate) > 0 && typedZero(line.final));
  const added = lines.filter((line) => RENAMED_KINDS.has(line?.kind) && blankOrZero(line.estimate) && visitorAmount(line.final) > 0);
  let best = null;
  for (const old of dropped) {
    for (const next of added) {
      if (old === next) continue;
      const gap = Math.abs(visitorAmount(old.estimate) - visitorAmount(next.final));
      // A $1,200 fee is not a $35 one under a new name.
      if (gap <= visitorAmount(old.estimate) / 2 && (!best || gap < best.gap)) best = { old, next, gap };
    }
  }
  return best;
}

/**
 * A fee dropped to zero and another added at about the same amount may be the same service renamed.
 * A model once treated that as a flat refund of the new fee. If another helper already changed the lead, that lead stays.
 */
export function withRenamedReason(result, args) {
  if (!(result?.owed_minor > 0) || typeof result?.answer !== "string" || !Array.isArray(result?.reasons)) return result;
  const pair = renamedPair(Array.isArray(args?.lines) ? args.lines : []);
  if (!pair) return result;
  const extra = Math.max(0, Math.round((visitorAmount(pair.next.final) - visitorAmount(pair.old.estimate)) * 100));
  const before = money(Math.round(visitorAmount(pair.old.estimate) * 100));
  const why = `If it is the same service under a new name, ${extra ? `only ${money(extra)} is owed for it, the part above the old estimate of ${before}` : `nothing is owed for it, because it is not above the old estimate of ${before}`}. If it is a different service, the new fee counts in full. Ask the lender whether it replaced the old one.`;
  const reasons = result.reasons.includes(why) ? result.reasons : [...result.reasons, why];
  const first = (result.answer.match(/^.*?[.?!](?:\s+|$)/) || [result.answer])[0].trim();
  if (first !== `Possible refund of ${money(result.owed_minor)}.`) {
    return reasons === result.reasons ? result : { ...result, reasons };
  }
  const rest = result.answer.replace(/^.*?[.?!](?:\s+|$)/, "");
  const lead = `Possible refund of ${money(result.owed_minor)}, unless the ${feeLabel(pair.next.name)} is the ${feeLabel(pair.old.name)} under a new name.`;
  return { ...result, answer: lead + (rest ? ` ${rest}` : ""), reasons };
}

const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const UNIT_DAYS = { day: 1, week: 7, month: 30, year: 365 };
const DAY = 86400000;
// The visitor's own closing: not a case the lender closed, a closing still to come, or the day they applied.
const OWN_CLOSED = /\b(?:(?:I|we)(?:['’]ve| have)? (?:already )?closed|closed (?:on )?(?:the |our |my )?(?:house|home|loan|it)?|since (?:the |our |my )?closing|since (?:I|we) closed|closing was)\b/i;
const NOT_CLOSED = /\bclosed (?:my|our|the) (?:case|file|application|account)\b|\bappl(?:ied|ication)\b|\bclos(?:e|ing) in\b|(?:\bnot|n['’]?t)(?: yet| even)? closed\b|\bpre-?approv|\b(?:last|previous|first|old|other) (?:house|home|loan|place)\b|\b(?:we['’]?re|we are|I['’]?m|I am) closing\b/i;

/** Whether the visitor says they closed clearly more than 60 days ago. "Two months ago" can still be within them. */
export function closedLongAgo(now = new Date()) {
  const late = (year, month, day) => (now - new Date(year, month, day)) / DAY > 61;
  return visitorMessages().some((message) => message.split(/(?<=[.?!])\s+|\n+/).some((sentence) => {
    if (!OWN_CLOSED.test(sentence) || NOT_CLOSED.test(sentence)) return false;
    const said = sentence.toLowerCase().replace(/\b[a-z]+\b/g, (word) => (NUMBER_WORDS.includes(word) ? NUMBER_WORDS.indexOf(word) : word));
    const ago = said.match(/\b(\d+|an?|over a|almost a) (day|week|month|year)s?(?: and a half)? (?:ago|since)\b/);
    if (ago) return (Number(ago[1]) || 1) * UNIT_DAYS[ago[2]] > 61;
    if (/\blast year\b/.test(said)) return late(now.getFullYear() - 1, 11, 31);
    const named = said.match(new RegExp(`\\b(?:in|on|last) (${MONTHS.join("|")})[a-z]*\\.?(?: (\\d{1,2})(?:st|nd|rd|th)?\\b)?,?(?: (20\\d\\d))?`));
    if (!named) return false;
    const month = MONTHS.indexOf(named[1]);
    const year = Number(named[3]) || now.getFullYear() - (month > now.getMonth() ? 1 : 0);
    return named[2] ? late(year, month, Number(named[2])) : late(year, month + 1, 0);
  }));
}

/** A model once told a visitor who closes tomorrow that they may lose the refund by closing first. */
export function withSigningReason(result) {
  if (!(result?.owed_minor > 0) || !Array.isArray(result?.reasons) || closedLongAgo()
    || !visitorMessages().slice(-2).some((message) => SIGNING.test(message))) return result;
  return { ...result, reasons: [...result.reasons, SIGNING_NOTE] };
}

/**
 * When closing was more than 60 days ago, the lender's own 60-day repair window has passed.
 * Does nothing with no document, like its neighbours.
 */
export function withLateReason(result) {
  if (!(result?.owed_minor > 0) || !Array.isArray(result?.reasons) || !closedLongAgo()) return result;
  const reasons = result.reasons.filter((reason) => reason !== SIGNING_NOTE);
  return reasons.includes(LATE_NOTE) ? { ...result, reasons } : { ...result, reasons: [...reasons, LATE_NOTE] };
}

/** When nothing is owed, the check writes no letter. */
export function withNoLetterReason(result) {
  if (result?.owed_minor !== 0 || result?.letter != null || !Array.isArray(result?.reasons) || result.reasons.includes(NO_LETTER)) return result;
  return { ...result, reasons: [...result.reasons, NO_LETTER] };
}

/**
 * When a company the visitor found rose more than 10%, say what the rise would have been in the other groups.
 * First such line only.
 */
export function withWhatIf(result, args) {
  if (!result || typeof result !== "object") return result;
  const line = (Array.isArray(args?.lines) ? args.lines : []).find((item) => {
    if (item?.kind !== "own_choice") return false;
    const estimate = visitorAmount(item.estimate);
    const rise = visitorRise(item);
    return Number.isFinite(estimate) && estimate >= 0 && rise > Math.round(estimate * 10);
  });
  if (!line) return result;
  const rise = visitorRise(line);
  const over = rise - Math.round(visitorAmount(line.estimate) * 10);
  const name = String(line.name || "this fee").toLowerCase();
  return { ...result, what_if: `Only if they ask what if: had the ${name} gone to an independent company from the lender's list, it would be in the 10% group; by itself it could rise ${money(rise - over)}, so ${money(over)} of the ${money(rise)} rise would be over that limit. Had the lender required the company, or had it been the lender's affiliate, the whole rise of ${money(rise)} would be over the limit.` };
}

/**
 * When the visitor says the seller was to pay a named fee, say that the promise is in the contract. Unlike a signing
 * note, this is added even when nothing is owed: the fee can sit on the buyer's side with no limit broken. A seller
 * credit note is about a different amount that was not checked, so both stay when both apply.
 */
export function withSellerPromiseReason(result) {
  if (!Array.isArray(result?.reasons) || !sellerPromisedFee() || result.reasons.includes(SELLER_PROMISE)) return result;
  return { ...result, reasons: [...result.reasons, SELLER_PROMISE] };
}

// Only the server's own four sentences (arbiter/rules.py), so no other number is ever rewritten.
const CENTS_SENTENCE = /^(?:Zero-tolerance increases total N minor units|10% aggregate: actual N vs cap N minor units|Required tolerance cure N; recorded credit N; shortfall N|Disclosed finance charge N vs computed N; understatement N)$/;
const CENTS = /\b\d+(?:\.\d+)?\b(?!%)/g;

/** A finding's sentence with its cents written as dollars: a model once read "actual 298000 vs cap 286000" as $1,200 over, not $120. */
function sentenceInDollars(text) {
  if (!CENTS_SENTENCE.test(text.replace(CENTS, "N"))) return text;
  const sums = /actual (\d+) vs cap (\d+(?:\.\d+)?)/.exec(text);
  const over = sums ? sums[1] - Math.round(Number(sums[2])) : 0;
  return text.replace(CENTS, (cents) => money(Math.round(Number(cents)))).replace(/ minor units\b/, "")
    + (over > 0 ? `; ${money(over)} over the cap` : "");
}

/** The same result with each amount in cents also written in dollars: a model once turned 12000 into $12.00. */
export function withDollars(value) {
  if (typeof value === "string") return sentenceInDollars(value);
  if (Array.isArray(value)) return value.map(withDollars);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => /_minor$/.test(key) && Number.isSafeInteger(item)
    ? [[key, item], [key.replace(/_minor$/, "_usd"), money(item)]]
    : [[key, withDollars(item)]]));
}

/** What the lender still owes, in words: a model once read a recorded credit of $0.00 as nothing owed on a case that owes $615. */
export function withOwed(reply) {
  const data = reply?.data;
  const cure = (Array.isArray(data?.blocking_reasons) ? data.blocking_reasons : []).find((reason) => reason?.rule_id === "TRID_CURE");
  const shortfall = data?.amounts?.trid_cure_shortfall_minor ?? Number(/shortfall (\d+)/.exec(cure?.message || "")?.[1]);
  if (!(shortfall > 0)) return reply;
  return { ...reply, owed_to_buyer: `The lender still owes the buyer ${money(shortfall)}. Any recorded credit is already taken off.`, data };
}

/** Who still has to send a paper, in words: a model once told the visitor "nothing has been sent by you yet". */
export function withWaiting(reply) {
  const waiting = (Array.isArray(reply?.data?.tasks) ? reply.data.tasks : [])
    .filter((task) => task?.state === "INVITED" && task.submission_count === 0 && task.assignee_name)
    .map((task) => `${task.assignee_name} was asked for the ${String(task.kind).toLowerCase().replaceAll("_", " ")} and has not sent it yet. It has to come from ${task.assignee_name}. This is a made-up sample case, so the person asking in this chat has nothing to send or do.`);
  return waiting.length ? { ...reply, waiting_for: waiting } : reply;
}

export class SiteActions {
  /**
   * Fetch one public JSON resource from this origin.
   *
   * :param path: An absolute path on this origin, starting with /v1/public/.
   * :param input: When given, the JSON body to POST.
   * :return: The decoded JSON body; throws an Error with .code on a non-2xx response.
   */
  static async request(path, input) {
    const send = input === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) };
    const limit = AbortSignal.timeout(20_000);
    const checkTime = () => {
      if (limit.aborted) throw Object.assign(new Error("The public case read took too long. Try again."), { code: "TIMEOUT" });
    };
    let response;
    try {
      response = await fetch(`${apiRoot()}${path}`, { ...send, cache: "no-store", credentials: "omit", signal: limit });
    } catch (error) {
      checkTime();
      if (error instanceof TypeError) {
        throw Object.assign(new Error("Could not reach the server. Check your connection and try again."), { code: "NETWORK_ERROR" });
      }
      throw error;
    }
    let body = null;
    let badJson = false;
    try {
      body = await response.json();
    } catch {
      checkTime();
      badJson = true;
    }
    if (!response.ok) {
      const error = new Error(body?.message || `The public case read failed (HTTP ${response.status}).`);
      error.code = body?.code || `HTTP_${response.status}`;
      error.status = response.status;
      throw error;
    }
    if (badJson) {
      const error = new Error(`The public case read did not return JSON (HTTP ${response.status}).`);
      error.code = "INVALID_JSON";
      error.status = response.status;
      throw error;
    }
    return body;
  }

  /**
   * Register the catalog's read-only capabilities with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static async registerActions(actions) {
    const catalog = await SiteActions.request("/v1/public/capabilities");
    for (const cap of catalog.items || []) {
      // Allowlist and effect check: only the six read capabilities can ever be registered.
      if (cap.effect !== "read" || !ALLOWED.has(cap.name)) continue;
      // With a bill handed over privately, the check takes no arguments: the figures arrive as sly_data.
      if (cap.name === BILL_CHECK && privateBill()) {
        actions.register({
          name: cap.name,
          description: "Check the visitor's own closing bill, which this page already holds privately. Takes no "
            + "arguments: do not ask for figures. Returns only which limits were broken, by how much, and what is owed.",
          effect: "read",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          slyData: { reads: ["private_bill"] },
          timeoutMs: 20000,
          execute: async (_args, { slyData }) => {
            if (!slyData?.private_bill) throw new Error("The private bill is no longer held. Check it again on the bill check page.");
            return findingsOnly(await SiteActions.request("/v1/public/bill-check", slyData.private_bill));
          },
        });
        continue;
      }
      actions.register({
        name: cap.name,
        description: `${cap.description} Read only.`.slice(0, 1000),
        effect: "read",
        inputSchema: cap.input_schema,
        timeoutMs: 20000,
        execute: async (args) => {
          if (cap.method !== "POST") {
            notSampleCase();
            return withDollars(withWaiting(withOwed(await SiteActions.request(`/v1/public/cases/${encodeURIComponent(args.case_ref)}/${encodeURIComponent(cap.name)}`))));
          }
          const other = otherLoan();
          if (other === "own") throw new Error(`Nothing was checked. Say: ${explainClosingRule({ topic: "other_loans" }).answer}`);
          if (otherDeal()) throw new Error(`Nothing was checked. Say: ${explainClosingRule({ topic: "other_deals" }).answer}`);
          if (escrowDepositAlone(args)) throw new Error(`Nothing was checked. Say: ${explainClosingRule({ topic: "escrow_deposit" }).answer}`);
          // A model once filed a refinance that pays off a HELOC as the HELOC.
          if (other === "aside") args = { ...args, transaction_type: "closed_end" };
          const { args: withoutSeller, note: sellerNote } = withoutSellerCredit(args);
          askWhichFees(withoutSeller);
          notSameAsNew(withoutSeller);
          askWhoChose(withoutSeller);
          const { args: checked, note } = withoutLenderPaid(withoutSeller);
          if (!note) askForCredit(checked);
          notPrepaid(withoutSeller);
          notUnlimitedTax(withoutSeller);
          notRecording(withoutSeller);
          notOwnBroker(withoutSeller);
          notOptional(withoutSeller);
          askWhoRequired(withoutSeller);
          const sent = withoutGuessedDate(checked);
          const result = withRoomLeftReason(withTransferTaxReason(withTenPercentReason(withNoLimitReason(
            await SiteActions.request("/v1/public/bill-check", sent), checked), checked), checked));
          const notes = [sellerNote, note].filter(Boolean);
          const noted = notes.length && Array.isArray(result?.reasons) ? { ...result, reasons: [...result.reasons, ...notes] } : result;
          const done = withDollars(withWhatIf(withNoLetterReason(withSellerPromiseReason(withLateReason(withSigningReason(withRenamedReason(withUnlockedReason(withLenderReason(withCreditReason(noted, checked)), checked), checked))))), checked));
          const kept = Array.isArray(sent?.lines) ? sent.lines : [];
          const not_checked = (Array.isArray(args?.lines) ? args.lines : [])
            .filter((line) => !kept.includes(line))
            .map((line) => line?.name);
          return not_checked.length ? { ...done, not_checked } : done;
        },
      });
    }
    actions.register(DATE_CHECK_ACTION);
    actions.register(RULE_EXPLAIN_ACTION);
  }
}

export const registerActions = SiteActions.registerActions;
