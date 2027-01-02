// Checks the amounts in each answer against the records this chat has read.
//
// The agent's tools return exact figures, but the model writes the sentence. It can add two amounts
// that must stay apart, or misquote one. After every answer this page, not the model, looks for each
// dollar amount and rate in what Verdict's server returned and says under the answer where it is from.

import { describeRule, formatUsd } from "./guided.js";
import { sellerPromisedFee, SELLER_PROMISE } from "./site-actions.js";

const NAMES = Object.freeze({
  trid_cure_minor: "credit owed to the borrower",
  required_cure_minor: "credit owed to the borrower",
  trid_cure_shortfall_minor: "credit still to be recorded",
  cure_credit_minor: "credit recorded so far",
  finance_charge_understatement_minor: "finance charge too low by",
  original_pct: "disclosed APR",
  computed_pct: "computed APR",
  apr_pct: "computed APR",
  delta_pp: "difference between the two APRs",
  finance_charge_minor: "computed finance charge",
  principal_minor: "loan amount",
  payment_minor: "monthly payment",
});
const nameOf = (key) => NAMES[key] || key.replace(/_(minor|pct|pp)$/, "").replace(/_/g, " ");

const number = (text) => Number(String(text).replace(/,/g, ""));
const cents = (amount) => `usd:${Number(Math.abs(amount).toFixed(4))}`;
const rate = (value) => `pct:${Math.abs(Number(value))}`;
const FOREIGN_CODES = ["EUR", "GBP", "CHF", "CAD", "AUD", "JPY", "NZD", "SEK", "NOK", "DKK", "MXN", "BRL", "INR", "CNY", "HKD", "SGD", "KRW", "PLN", "ZAR"];
const CURRENCY = Object.fromEntries([
  ["€", "eur"], ["£", "gbp"],
  ...FOREIGN_CODES.map((code) => [code.toLowerCase(), code.toLowerCase()]),
]);
const SYMBOLS = { eur: "€", gbp: "£" };
const FOREIGN_RE = FOREIGN_CODES.join("|");
const foreign = (unit, amount) => `${CURRENCY[unit.toLowerCase()]}:${Number(amount.toFixed(4))}`;
const pct = (n) => (!n.includes(".") && (Number(n) === 10 || Number(n) === 100) ? null : rate(n));
const SCALE = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6 };

// Each way an answer may write a figure. A match is blanked out, so no later pattern reads it again.
const PATTERNS = [
  [new RegExp(`(€|£|\\b(?:${FOREIGN_RE})\\b)\\s?(\\d[\\d,]*(?:\\.\\d+)?)(?:\\s?(k|thousand|m|million)\\b)?`, "gi"), (unit, n, scale) => foreign(unit, number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)(?:\\s?(k|thousand|m|million)\\b)?\\s*(€|£|(?:${FOREIGN_RE})\\b)`, "gi"), (n, scale, unit) => foreign(unit, number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [/(?:US\$|USD|\$)\s?[-−]?(\d[\d,]*(?:\.\d+)?)(?:\s?(k|thousand|m|million)\b)?/gi, (n, scale) => cents(number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [/(\d[\d,]*(?:\.\d+)?)(?:\s?(k|thousand|m|million)\b)?\s*USD\b/gi, (n, scale) => cents(number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [/(\d[\d,]*(?:\.\d+)?)\s*(?:minor units?|cents?\b|¢)/gi, (n) => cents(number(n))],
  [/_minor\W{1,5}(\d+)/gi, (n) => cents(number(n))],
  [/(\d[\d,]*(?:\.\d+)?)\s*(?:(?:US )?dollars?|bucks?)\b/gi, (n) => cents(number(n) * 100)],
  [/(\d+(?:\.\d+)?)\s?(?:%|per ?cent\b|percentage points?\b|pp\b)/gi, (n) => pct(n)],
  // No unit written: only from 100 up, because "6.50 to 6.87%" is a rate.
  [/(?<![A-Za-z\d.,])((?:\d{3,}|\d{1,3}(?:,\d{3})+)\.\d{2})(?![\d]|\.\d|\s?(?:%|per ?cent\b|percentage points?\b|pp\b))/gi, (n) => cents(number(n) * 100)],
];

/** U+00A0, U+2009 and U+202F are thousands separators in "61 500", but not in "100.00 500.00" or "2026 500". */
const grouped = (text) => String(text || "").replace(/(?<![\d.,])\d{1,3}(?:[\u00A0\u2009\u202F]\d{3})+(?!\d)/g,
  (all) => all.replace(/\D/g, ","));

/** The distinct figures in a text, as "usd:<cents>", "eur:<cents>", "gbp:<cents>" and "pct:<rate>". */
export function figuresIn(text) {
  const found = new Set();
  // "12 CFR 1026.19(e)" is the rule, not $1,026.19.
  let rest = grouped(text).replace(/(?:\bCFR|§|\bsections?|\bReg(?:ulation|\.)? Z,?)\s*(?:§\s*)?10(?:02|24|26)\.\d{1,3}\b(?:(?:\([a-z0-9]+\))*(?:,|,? and|,? or)\s*10(?:02|24|26)\.\d{1,3}\b)*|(?<![\d$€.,]|\$\s|USD\s)\b10(?:24|26)\.\d{1,3}(?=\([a-z]\))/gi, " ");
  for (const [pattern, toFigure] of PATTERNS) {
    rest = rest.replace(pattern, (_all, ...groups) => {
      const figure = toFigure(...groups);
      if (figure) found.add(figure);
      return " ";
    });
  }
  return [...found];
}

/** Amounts a visitor typed without a dollar sign: "appraisal 550, origination 1,200". Not years, dates, rates or codes. */
function bareAmounts(text) {
  return [...String(text || "").matchAll(/(?<![\w$.,/-])(?!(?:19|20)\d\d(?!\d|,\d))(\d{1,3}(?:,\d{3})+|\d{3,6})(?![\w%/-]|[.,]\d|\s?(?:%|per ?cent\b))/g)]
    .map(([, amount]) => cents(number(amount) * 100));
}

/** A figure as a person writes it. */
export function figureText(figure) {
  const [kind, raw] = figure.split(":");
  const value = Number(raw);
  if (kind === "usd") return formatUsd(value);
  if (kind === "pct") return `${value}%`;
  const formatted = (value / 100).toLocaleString("en-US", value % 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : {});
  return SYMBOLS[kind] ? `${SYMBOLS[kind]}${formatted}` : `${kind.toUpperCase()} ${formatted}`;
}

const BILL_MONEY = new Set(["estimate", "final", "over", "estimate_total", "final_total", "limit"]);

/**
 * Note every amount and rate in one tool result.
 *
 * :param ledger: Map of figure to Map of case to {names, checks}: the fields that hold it, and the
 *     checks whose text mentions it.
 * :param result: What one of Verdict's read tools returned.
 */
export function rememberFigures(ledger, result) {
  const hasData = result && typeof result === "object" && "data" in result;
  // check_closing_bill returns its fields at the top level instead of wrapping them in data.
  const isBill = !hasData && result && typeof result === "object" && Number.isSafeInteger(result.owed_minor);
  // check_closing_date and explain_closing_rule return { answer } with no data and no owed_minor.
  const isSpoken = !hasData && !isBill && result && typeof result === "object" && typeof result.answer === "string";
  const caseRef = result?.case_ref || "Verdict";
  const add = (figure, kind, meaning) => {
    if (!ledger.has(figure)) ledger.set(figure, new Map());
    const cases = ledger.get(figure);
    if (!cases.has(caseRef)) cases.set(caseRef, { names: new Set(), checks: new Set() });
    cases.get(caseRef)[kind].add(meaning);
  };
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const check = value.rule_id && describeRule(value.rule_id);
    for (const [key, item] of Object.entries(value)) {
      if (isBill && key === "reasons" && Array.isArray(item)) {
        for (const figure of figuresIn(item.join("\n"))) add(figure, "names", "the bill check's reasons");
      } else if (isBill && key === "what_if") {
        for (const figure of figuresIn(item)) add(figure, "names", "the bill check's what-if, not your own bill");
      } else if (item && typeof item === "object") walk(item);
      else if (/_minor$/.test(key) && Number.isSafeInteger(item)) {
        if (check) add(cents(item), "checks", check);
        else add(cents(item), "names", nameOf(key));
      } else if (isBill && BILL_MONEY.has(key) && typeof item === "string" && /^\$\d[\d,]*\.\d{2}$/.test(item)) {
        for (const figure of figuresIn(item)) add(figure, "names", nameOf(key));
      } else if (/_(pct|pp)$/.test(key) && item != null && Number.isFinite(Number(item))) add(rate(item), "names", nameOf(key));
      else if (check && /^(summary|message)$/.test(key)) {
        // The engine's own sentences give whole cents without a unit: "actual 298000 vs cap 286000".
        for (const figure of figuresIn(item)) add(figure, "checks", check);
        // Bare cents only: not a $ amount, thousands or decimals, a date or hyphenated token, or a day count.
        for (const [amount] of String(item).matchAll(/(?<!\$\s?)(?<![\d.,-])\d+(?!,\d{3}|[\d-]|[.,]\d|\s?%|\s?pp\b|\s?days?\b)/g)) add(cents(Number(amount)), "checks", check);
      }
    }
  };
  if (isSpoken) {
    // Percentages only: an amount in a bill answer must still come from the check.
    for (const figure of figuresIn(result.answer)) if (figure.startsWith("pct:")) add(figure, "names", "the closing rule");
  }
  walk(hasData ? result.data : isBill ? result : undefined);
}

/** The figure in the records that this one is a rounded form of: 7.13% for 7.1288%, $563,181 for $563,181.28. */
function roundedFrom(figure, ledger) {
  const [kind, value] = figure.split(":");
  const decimals = (value.split(".")[1] || "").length;
  return [...ledger.keys()].find((known) => {
    const [knownKind, exact] = known.split(":");
    if (knownKind !== kind) return false;
    if (kind === "pct") return Number(exact).toFixed(decimals) === value;
    return Number(value) >= 100 && Math.round(Number(exact) / 100) * 100 === Number(value);
  });
}

/** Where a figure was read, once per case: "credit owed to the borrower in SYN-DEMO-0001". */
function placesOf(cases) {
  return [...cases].map(([caseRef, { names, checks }]) => (names.size
    ? `${[...names].join(", ")} in ${caseRef}`
    : `part of a check in ${caseRef} (${[...checks].join(", ")})`)).join("; ");
}

const ASKS = /\b(?:tell me|give me|send me|let me know|could you|can you|i(?:['’]ll)? need)\b/i;
const CLAIMS = /\b(?:owed?|owes|refund|over|overcharged|excess|back)\b/i;
const EXAMPLE = /\((?:for example|for instance|e\.g\.|such as|like)\b[^()]*\)/gi;

/** The answer without a bracketed example of how to type amounts: "Tell me both amounts (for example, appraisal $500, now $650)". */
function withoutExamples(answer) {
  return String(answer || "").split(/\n+/).map((line) => line.replace(EXAMPLE, (example, at) => (!CLAIMS.test(example) && ASKS.test(line.slice(0, at).split(/[.!?]\s/).at(-1)) ? " " : example))).join("\n");
}

const CHANGE_MONEY = String.raw`(?:US\$|USD|\$)\s?\d[\d,]*(?:\.\d+)?`;
const CHANGE_PAIR = [
  new RegExp(String.raw`(${CHANGE_MONEY})\s+to\s+(${CHANGE_MONEY})`, "gi"),
  new RegExp(String.raw`\bwas\s+(${CHANGE_MONEY})\s+and\s+is\s+now\s+(${CHANGE_MONEY})`, "gi"),
  new RegExp(String.raw`(${CHANGE_MONEY})\s+on (?:the|my) (?:loan )?(?:estimate|LE),?\s+(?:and|but|then)\s+(${CHANGE_MONEY})\s+on (?:the|my) (?:final|closing disclosure|CD|bill)`, "gi"),
  new RegExp(String.raw`\b(?:agreed|promised|supposed|offered)\b[^.?!$]{0,30}(${CHANGE_MONEY})[^.?!$]{0,80}\b(?:only|just)\b[^.?!$]{0,20}(${CHANGE_MONEY})`, "gi"),
  new RegExp(String.raw`(${CHANGE_MONEY})\s+instead of\s+(${CHANGE_MONEY})`, "gi"),
  new RegExp(String.raw`\bsaid\s+(${CHANGE_MONEY}).{0,80}?\bsays\s+(${CHANGE_MONEY})`, "gi"),
];

/** Differences of amounts the visitor gave as a change, each pair kept with its own two figures. */
function changeDiffs(question) {
  const diffs = new Set();
  const money = (text) => Math.round(number(String(text).replace(/[^\d.,]/g, "")) * 100);
  for (const sentence of String(question || "").split(/(?<=[.!?])\s+|\n+/)) {
    for (const pattern of CHANGE_PAIR) {
      for (const match of sentence.matchAll(pattern)) {
        const gap = Math.abs(money(match[1]) - money(match[2]));
        if (gap) diffs.add(cents(gap));
      }
    }
  }
  return diffs;
}

/** Sums from the newest bill check: the positive line rises, the estimates, and the finals. */
function billWorked(bill) {
  const sums = [];
  const add = (list) => {
    if (!Array.isArray(list) || !list.length) return;
    const total = list.reduce((all, amount) => all + amount, 0);
    if (total) sums.push(cents(total));
  };
  add(bill?.rises);
  add(bill?.estimates);
  add(bill?.finals);
  return sums;
}

const MONEY_BACK = /\b(?:refund\w*|ow(?:e|es|ed|ing)|overcharg\w*|return(?:s|ed)?|entitled|due(?! to\b)|credit(?:ed)? (?:you|the buyer|back)|back|reimburs\w*)\b/i;
const NO_MONEY_BACK = /\bno (?:\w+ )?refund(?: (?:is|was))?(?: (?:owed|due))?\b|\bnot (?:be )?(?:owed|due)\b|\bnothing is (?:owed|due)\b/gi;

/** Figures in sentences about money back, which a worked-out difference must not clear. "No refund is owed" is not about any. */
function refundFigures(answer) {
  return new Set(String(answer || "").split(/(?<=[.!?])\s+|\n+/)
    .filter((sentence) => MONEY_BACK.test(sentence.replace(NO_MONEY_BACK, " "))).flatMap((sentence) => [...figuresIn(sentence)]));
}

/**
 * Sort the figures of an answer by where they come from.
 *
 * :param answer: The text the visitor sees.
 * :param ledger: Figures of every record read in this chat.
 * :param question: Everything the visitor typed in this chat.
 * :param bill: The newest check_closing_bill this page kept, if any.
 * :return: {found: [[figure, where]], asked: [figure], worked: [figure], missing: [figure]}
 */
export function checkFigures(answer, ledger, question = "", bill = null) {
  const typed = new Set([...figuresIn(question), ...bareAmounts(question)]);
  const workedOut = new Set([...changeDiffs(question), ...billWorked(bill)]);
  const refunded = refundFigures(answer);
  const out = { found: [], asked: [], worked: [], missing: [] };
  for (const figure of figuresIn(withoutExamples(answer))) {
    if (!/^(?:usd|pct):/.test(figure)) {
      out.missing.push(figure);
      continue;
    }
    const exact = ledger.has(figure) ? figure : roundedFrom(figure, ledger);
    if (exact) out.found.push([figure, `${exact === figure ? "" : `rounded from ${figureText(exact)}, `}${placesOf(ledger.get(exact))}`]);
    else if (typed.has(figure)) out.asked.push(figure);
    else if (figure.startsWith("usd:") && workedOut.has(figure) && !refunded.has(figure)) out.worked.push(figure);
    else out.missing.push(figure);
  }
  return out;
}

const RELEASE = new RegExp([
  "\\b(?:case|correction|proposal|decision|loan|file|release|funding|closing|funds?)\\s+(?:(?:is|are|was|were|has been|have been)\\s+)?(?:now\\s+|already\\s+)?(?:released|disbursed|funded|authori[sz]ed|allowed|cleared)\\b",
  "\\b(?:release|disburse|wire)\\s+(?:the\\s+)?(?:funds?|loan|money|proceeds)\\b",
  "\\b(?:clear|cleared|ready|safe)\\s+to\\s+(?:close|fund|release|disburse)\\b",
].join("|"), "i");
const APPROVAL = /\b(?:case|correction|proposal|decision|loan|file|closing)\s+(?:(?:is|are|was|were|has been|have been)\s+)?(?:now\s+|already\s+)?approved\b/i;
// "The earliest closing allowed is Monday", "not approved", "until it is approved", "approved once a person agrees": no claim that it has happened.
const BEFORE = /\b(?:earliest|not|no|never|cannot|without|if|when|once|until|unless|before|whether|has to|have to|must|needs? to|waiting|pending|requires?|should|would|could|\w+n['’]t)\b/i;
const AFTER = /\b(?:if|when|once|until|unless|only)\b/i;
// "A human approver is the only one who can approve or release funds" says who may, not that it has happened.
const WHO_MAY = /\b(?:only (?:one|person|someone|(?:a |an? )?(?:separate )?(?:human|person|people|approver)s?)|(?:human|person)(?: approver)?)\b[^.!?;]{0,40}\b(?:can|may|could)\b/i;

// "After the cancellation period passes, the lender can disburse the funds" is the refinance rule, not a release.
const CANCEL_PERIOD = /^(?=.*\b(?:cancell?ation|rescission|cancel)\b).*\b(?:can|may|will)\b/i;

/**
 * Whether an answer claims an approval or release that the records read in this chat do not back.
 *
 * :param approved: Whether an approval is on record, or a function that says so for one sentence.
 */
export function claimsDecision(answer, approved = false) {
  return String(answer || "").split(/(?<=[.!?;])\s+|\n+/).some((sentence) => !sentence.trim().endsWith("?")
    && [RELEASE, ...((typeof approved === "function" ? approved(sentence) : approved) ? [] : [APPROVAL])].some((claim) => {
      const match = claim.exec(sentence);
      return match && !(claim === RELEASE && CANCEL_PERIOD.test(sentence)) && !WHO_MAY.test(sentence.slice(0, match.index)) && !BEFORE.test(sentence.slice(0, match.index) + match[0]) && !AFTER.test(sentence.slice(match.index + match[0].length));
    }));
}

// In Verdict's results these are always owed by the lender to the buyer, never the other way.
const OWED_NAMES = ["trid_cure_minor", "required_cure_minor", "trid_cure_shortfall_minor", "owed_minor"].map(nameOf);

// Only whole phrases in which the buyer is plainly the payer, ending there: a longer sentence may be about a fee.
const BUYER = "(?:you|(?:the\\s+)?(?:buyer|borrower))";
const LENDER = "(?:the|your)\\s+lender";
const AMOUNT = "(?:(?:an?|the|this|that)\\s+)?(?:(?:extra|additional|another|total)\\s+(?:of\\s+)?)?"
  + "(?:(?:tolerance\\s+)?(?:cure|refund|credit)\\s+of\\s+)?(?:US)?\\$\\s?\\d[\\d,]*(?:\\.\\d+)?(?:\\s+(?:tolerance\\s+)?(?:cure|refund|credit))?";
const REASON = "(?:because|since|due\\s+to|as\\s+a\\s+result)\\b";
const END = `(?=(?:\\s+(?:at|before)\\s+closing)?(?:\\s+(?:for|as|in)\\s+(?:the\\s+|an?\\s+)?(?:tolerance\\s+)?(?:cure|refund|credit))?\\s*(?:$|[;:(—]|[.,!](?!\\d)|${REASON}))`;
const MUST_PAY = "(?:must|needs?\\s+to|has\\s+to|have\\s+to|(?:is|are)\\s+required\\s+to)\\s+(?:(?:still|now|also)\\s+)?(?:pay|repay)(?:\\s+back)?";
const BUYER_OWES = [
  `\\b${BUYER}\\s+(?:(?:will|do|does|still|now|also)\\s+)*owes?\\s+(?:${LENDER}\\s+)?${AMOUNT}(?:\\s+to\\s+${LENDER})?${END}`,
  `\\b${BUYER}\\s+${MUST_PAY}\\s+(?:${LENDER}\\s+${AMOUNT}|${AMOUNT}\\s+to\\s+${LENDER})${END}`,
  `${AMOUNT}\\s+(?:is|are)\\s+(?:(?:still|now)\\s+)?owed\\s+by\\s+${BUYER}(?:\\s+to\\s+${LENDER})?${END}`,
].map((source) => new RegExp(source, "i"));
const DOUBT = /\b(?:no|not|never|nothing|nobody|neither|nor|cannot|without|if|when|once|until|unless|whether|would|could|should|may|might|how much|what|\w+n['’]t)\b/i;
const CORRECTED = /\b(?:wrong|false|incorrect|incorrectly|myth|mistake|mistaken|mistakenly|error|thinks?|said|says|saying|claims?|claimed|believes?|suggests?|earlier|sorry|instead|rather than)\b/i;
const RIGHT_WAY = /\b(?:owed to|you are owed|lender owes)\b/i;

// The same sum can also be a real cost, such as a lender fee that is being refunded.
const COST = /\b(?:fees?|charges?|costs?|tax(?:es)?|premium|insurance|appraisal|payments?|principal|interest|escrow|title|county|seller)\b/i;

/** Whether an answer says the buyer owes the lender an amount that the records say the lender owes the buyer. */
export function claimsBuyerOwes(answer, ledger) {
  const owed = new Map();
  const others = new Map();
  for (const [figure, cases] of ledger) {
    const isOwed = figure !== "usd:0" && [...cases.values()].some(({ names }) => OWED_NAMES.some((name) => names.has(name)));
    (isOwed ? owed : others).set(figure, cases);
  }
  const isOwedAmount = (figure) => owed.has(figure)
    || (!others.has(figure) && Boolean(roundedFrom(figure, owed)) && !roundedFrom(figure, others));
  return String(answer || "").replace(/\*\*/g, "").split(/(?<=[.!?;])\s+|\n+/).some((sentence) => !/\?["'”’)]*$/.test(sentence.trim())
    && !CORRECTED.test(sentence) && !RIGHT_WAY.test(sentence)
    && BUYER_OWES.some((claim) => {
      const match = claim.exec(sentence);
      if (!match) return false;
      const before = sentence.slice(0, match.index);
      // "The lender that overcharged the buyer owes $615" is the right way round.
      const after = sentence.slice(match.index + match[0].length);
      return !/\blender\b/i.test(before) && !DOUBT.test(before + match[0]) && !/\b(?:if|unless|when|only)\b/i.test(after)
        && !COST.test(before) && !COST.test(after.split(new RegExp(`\\b${REASON}`, "i"))[0])
        && figuresIn(match[0]).some(isOwedAmount);
    }));
}

// Plain claims that the lender owes the buyer an amount.
const PAID = `(?:(?:about|approximately|roughly)\\s+)?${AMOUNT}`;
const TO_BUYER = `(?:\\s+to\\s+${BUYER})?`;
const MUST = "(?:must|needs?\\s+to|has\\s+to|(?:is|are)\\s+required\\s+to)\\s+(?:(?:still|now|also)\\s+)?";
const LENDER_OWES = [
  `\\b${LENDER}\\s+(?:(?:will|does|still|now|also)\\s+)*owes?\\s+(?:${BUYER}\\s+)?${PAID}${TO_BUYER}`,
  `\\b${LENDER}\\s+${MUST}(?:credit|refund)\\s+(?:${BUYER}\\s+)?${PAID}${TO_BUYER}`,
  `\\b${LENDER}\\s+${MUST}(?:pay|repay)(?:\\s+back)?\\s+(?:${BUYER}\\s+${PAID}|${PAID}\\s+to\\s+${BUYER})`,
  `\\b${BUYER}\\s+(?:is|are)\\s+owed\\s+${PAID}(?:\\s+by\\s+${LENDER})?`,
  `${PAID}\\s+is\\s+owed\\s+to\\s+${BUYER}(?:\\s+by\\s+${LENDER})?`,
  `\\btotal\\s+(?:(?:credit|refund|amount)\\s+)?(?:(?:that\\s+)?${LENDER}\\s+owes(?:\\s+${BUYER})?|owed\\s+by\\s+${LENDER})\\s+is\\s+${PAID}`,
].map((source) => new RegExp(source, "i"));
// The finance charge named as the reason for the amount, not merely mentioned near it.
const FC = "(?:(?:the|an?|your)\\s+)?(?:\\$[\\d,.]+\\s+)?(?:(?:understatement|error|gap)\\s+(?:of|in)\\s+the\\s+)?(?:(?:understated|misstated|disclosed)\\s+)?finance[\\s-]+charge\\b";
const FC_AFTER = new RegExp(`^(?:\\s+(?:in\\s+total|(?:at|before)\\s+closing))*,?\\s+(?:for|because(?:\\s+of)?|since|due\\s+to|as\\s+a\\s+result\\s+of)\\s+${FC}`, "i");
const FC_BEFORE = new RegExp(`^\\s*(?:(?:because|since|as)\\s+${FC}[^,]*,\\s*(?:so\\s+)?|for\\s+${FC}[^,:]*[,:]\\s*|${FC}\\s+(?:is|was)\\s+(?:too\\s+low|understated)[^,]*,\\s*(?:so|therefore)\\s+)$`, "i");
const TOTAL = /\b(?:a total of|in total|altogether|total (?:(?:credit|refund|amount) )?(?:(?:that )?(?:the|your) lender|owed by))\b/i;
const NOTHING_AFTER = /^(?:\s+(?:in\s+total|altogether))?(?:\s+(?:at|before)\s+closing)?\s*[.!]?["'”’)]*\s*$/i;
const OTHER_AMOUNT = /\b(?:only|separate|separately|unrelated|apart from)\b/i;
// Words for a fee that went over its limit: that part of the credit can equal the gap.
const OVER_LIMIT = /\b(?:tolerance|limits?|increase[sd]?|rise|rises|rose|risen|went up)\b|\b(?:10%|ten[\s-]percent)/i;
// "Two amounts are owed to the buyer: … and a $495 finance-charge understatement" or "owes you $615 and a $495 finance
// charge gap". The gap is named outright here, so a fee of the same size is no excuse.
const GAP = "finance[\\s-]+charge\\s+(?:understatement|error|gap|shortfall)";
const GAP_ITEM = `((?:(?:an?|the|another)\\s+)?(?:${AMOUNT}\\s+(?:(?:for|in)\\s+(?:the|an?)\\s+)?${GAP}|${GAP}\\s+of\\s+${AMOUNT}))(?!\\s*,?\\s*(?:which|that|is|was|must|needs|has|but)\\b)`;
const NOT_APART = "(?:(?!\\b(?:separately|separate\\s+from|apart|besides|unlike|unrelated|while|not\\s+(?!combined|offset|added|netted))\\b).){0,300}?";
const TWO = "two\\s+(?:\\w+\\s+){0,2}(?:amounts|sums)\\b";
const GAP_LISTED = [
  `\\b(?:two|both|these)\\s+(?:\\w+\\s+){0,2}(?:amounts|sums)\\s+(?:are|is)\\s+(?:(?!not\\b)\\w+\\s+)?(?:owed|due|payable)\\s+to\\s+${BUYER}\\b(?!['’]s)${NOT_APART}${GAP_ITEM}`,
  `\\b(?:${LENDER}\\s+(?:owes|${MUST}(?:pay|credit|refund))\\s+${BUYER}|${BUYER}\\s+(?:is|are)\\s+owed)\\s+(?:${TWO}|${AMOUNT})${NOT_APART}\\band\\s+${GAP_ITEM}(?=\\s*(?:[.;,)]|$))`,
].map((source) => new RegExp(source, "i"));
const GAP_NAME = nameOf("finance_charge_understatement_minor");

/**
 * Whether an answer says the lender owes the buyer the finance charge gap: for the finance charge, or as the total.
 * The same sum can also be a fee that is part of the credit, so the amount alone is never enough.
 */
export function claimsWrongAmount(answer, ledger, question = "") {
  const gap = new Map();
  const rest = new Map();
  for (const [figure, cases] of ledger) {
    const names = [...cases.values()].flatMap((entry) => [...entry.names]);
    const onlyGap = figure !== "usd:0" && names.length > 0 && names.every((name) => name === GAP_NAME);
    (onlyGap ? gap : rest).set(figure, cases);
  }
  // A whole-dollar figure that could also be a rounded form of anything else is left alone.
  const isGap = (figure) => !rest.has(figure) && !roundedFrom(figure, rest)
    && (gap.has(figure) || Boolean(roundedFrom(figure, gap)));
  const text = String(answer || "").replace(/\*\*/g, "");
  const noCost = (part) => !OVER_LIMIT.test(part) && !COST.test(part.replace(/finance[\s-]+charges?/gi, ""));
  // A total is only doubtful when the answer gives no real total and names no fee it could be part of.
  const bare = noCost(`${question}\n${text}`) && !figuresIn(text).some((figure) => !isGap(figure) && (ledger.has(figure) || roundedFrom(figure, ledger)));
  const sentences = text.split(/(?<=[.!?;])\s+|\n+/);
  // A list under "Two amounts are owed to you:" is one claim, so its lines that start with an amount are joined to it.
  const joined = text.replace(/:\s*\n\s*/g, ": ").replace(/\n+\s*(?:[-*•]\s*)?(?=(?:(?:an?|the)\s+)?(?:US)?\$|finance[\s-]+charge)/gi, " and ");
  const listed = joined.split(/(?<=[.!?;])\s+|\n+/).flatMap((sentence) => GAP_LISTED.map((claim) => claim.exec(sentence))
    .filter((match) => match && !CORRECTED.test(sentence.slice(0, match.index)) && !DOUBT.test(sentence.slice(0, match.index))
      && !/\?["'”’)]*$/.test(sentence.trim())).flatMap((match) => figuresIn(match[1])));
  if (listed.some((figure) => figure !== "usd:0" && [...(ledger.get(figure)?.values() || [])].some(({ names }) => names.has(GAP_NAME)))) return true;
  return sentences.some((sentence) => !/\?["'”’)]*$/.test(sentence.trim())
    && !CORRECTED.test(sentence) && !DOUBT.test(sentence) && !OTHER_AMOUNT.test(sentence)
    && LENDER_OWES.some((claim) => {
      const match = claim.exec(sentence);
      if (!match || !figuresIn(match[0]).some(isGap)) return false;
      const before = sentence.slice(0, match.index);
      const after = sentence.slice(match.index + match[0].length);
      if (noCost(sentence) && (FC_AFTER.test(after) || FC_BEFORE.test(before))) return true;
      return bare && TOTAL.test(sentence) && NOTHING_AFTER.test(after) && /^\s*(?:(?:so|yes|overall|the),?\s+)?$/i.test(before);
    }));
}

/** A typed line amount in cents, or null when it is blank or junk. */
function lineMinor(value) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  const amount = Number(text.replace(/[$,\s]/g, ""));
  if (!Number.isFinite(amount)) return null;
  const minor = Math.round(amount * 100);
  return Number.isSafeInteger(minor) ? minor : null;
}

const REFUND_SUM = "(?:(?:an?|the|this|that|possible|full|entire|about|around|approximately|roughly|up\\s+to|(?:a\\s+)?total\\s+of)\\s+)*"
  + "(?:US)?\\$\\s?\\d[\\d,]*(?:\\.\\d+)?";
const REFUND_CLAIM = [
  `\\brefund(?:ed)?(?:\\s+(?:amount|of|you|is|was|will\\s+be|would\\s+be|should\\s+be|comes\\s+to))*:?\\s+${REFUND_SUM}`,
  `${REFUND_SUM}\\s+refund\\b`,
  `\\blender\\s+(?:(?:likely|probably|may|still)\\s+)*owes?\\s+you\\s+${REFUND_SUM}`,
  `\\b(?:are|is|be)\\s+owed\\s+${REFUND_SUM}`,
  `\\bget\\s+(?:${REFUND_SUM}\\s+back\\b|back\\s+${REFUND_SUM})`,
].map((source) => new RegExp(source, "gi"));
const REFUND_DENIED_BEFORE = /\b(?:not|no|never|nothing|cannot|instead of|rather than)\b|n['’]t\b/i;
const REFUND_DENIED_AFTER = /^\s*(?:is|was|would be)\s+(?:wrong|incorrect|not|too (?:much|high))\b/i;

/**
 * Whether an answer calls a line's estimate or final the refund, when that amount is not what the check found owed.
 *
 * :param answer: The text the visitor sees.
 * :param check: The bill kept by this page: newest owed_minor and line amounts, and the right amounts of the session.
 */
export function claimsWrongRefund(answer, check) {
  if (!check || !Array.isArray(check.lines) || !check.lines.length) return false;
  const fees = new Set(check.lines);
  const right = check.right instanceof Set ? check.right : new Set(check.right || []);
  return String(answer || "").replace(/\*\*/g, "").split(/(?<=[.!?;])\s+|\n+/).some((sentence) => {
    if (/\?["'”’)]*$/.test(sentence.trim())) return false;
    return REFUND_CLAIM.some((claim) => [...sentence.matchAll(claim)].some((match) => {
      const before = sentence.slice(0, match.index);
      if (REFUND_DENIED_BEFORE.test(before.split(/[,;:]/).at(-1)) || REFUND_DENIED_AFTER.test(sentence.slice(match.index + match[0].length))) return false;
      return figuresIn(match[0]).some((figure) => {
        if (!figure.startsWith("usd:")) return false;
        const amount = Number(figure.slice(4));
        return fees.has(amount) && !right.has(amount);
      });
    }));
  });
}

const SELF = "(?:i|we|this\\s+(?:chat|agent|assistant|session)|the\\s+(?:agent|assistant|chat))";
const NOT_YET = "(?:\\s+(?:did\\s+not|didn['’]t|have\\s+not|haven['’]t|has\\s+not|hasn['’]t|never)|['’]ve\\s+(?:not|never))(?:\\s+yet)?";
const WAS = "(?:was|were|has\\s+been|have\\s+been)";
const DONE_TO = "(?:contacted|asked|reached|queried)";
const THIRD = "partners?(?:\\s+sites?)?";
// "I didn't ask the insurer for a refund" or "about the deductible" is about one question, not the contact.
const WHOLE = "\\b(?!\\s+(?:for|to|about|if|whether|else|other)\\b)";
// Says that nobody at all was asked, or that nothing at all was sent.
const DENIED_ALL = [
  `\\b${SELF}${NOT_YET}\\s+(?:contact(?:ed)?|ask(?:ed)?|reach(?:ed)?\\s+out\\s+to)\\s+(?:any(?:one|body)|(?:an?y?\\s+|the\\s+)?${THIRD})${WHOLE}`,
  `\\b${SELF}${NOT_YET}\\s+(?:sen[dt]|request(?:ed)?|ma[dk]e)\\s+(?:anything|(?:an?y?\\s+)(?:requests?|questions?|messages?|contact))\\b(?!\\s+(?:to|of|from)\\s+you\\b)`,
  `\\b${SELF}(?:['’]ve|\\s+have|\\s+has)?\\s+(?:sent|requested|asked|contacted|made)\\s+(?:nothing|no\\s+(?:one|requests?|contact|${THIRD}))\\b`,
  `\\b${SELF}(?:['’]ve|\\s+have|\\s+has)?\\s+only\\s+read\\b.*\\bnothing\\s+${WAS}\\s+(?:\\w+,?\\s+(?:or\\s+)?){0,3}(?:requested|sent|asked)\\b(?!\\s+(?:to|of|from)\\s+you\\b)`,
  `\\bnothing\\s+${WAS}\\s+(?:requested|sent|asked)\\s+(?:by\\s+${SELF}|(?:to|from|of)\\s+(?:any(?:one|body)|them|(?:an?y?\\s+|the\\s+)?${THIRD}))\\b`,
  `\\bno\\s+requests?\\s+${WAS}\\s+(?:sent|made)\\s*(?:[.!,;]|$|to\\s+(?:an?y?\\s+|the\\s+)?${THIRD})`,
  `\\b(?:nobody|no\\s+(?:one|${THIRD})|none\\s+of\\s+the\\s+${THIRD})\\s+${WAS}\\s+${DONE_TO}\\b`,
].map((source) => new RegExp(source, "i"));
// Says that one named company was not asked: only wrong when that company was.
const COMPANIES = [["insur", "(?:insurer|insurance\\s+company|harborline(?:\\s+insurance)?)"],
  ["title", "(?:title\\s+company|settlement\\s+agent|keystone(?:\\s+title(?:\\s+(?:&|and)\\s+escrow)?)?)"]]
  .map(([asked, name]) => [asked, new RegExp(`\\b${SELF}${NOT_YET}\\s+(?:contact(?:ed)?|ask(?:ed)?|reach(?:ed)?\\s+out\\s+to)\\s+(?:the\\s+)?${name}${WHOLE}`
    + `|\\b${name}\\s+${WAS}\\s+(?:not|never)\\s+${DONE_TO}\\b`, "i")]);

/**
 * Whether an answer denies a contact this chat made.
 *
 * :param answer: The answer's text.
 * :param asked: Names of the partners the visitor allowed this chat to ask.
 */
export function deniesContact(answer, asked) {
  const names = [...asked].join(" ").toLowerCase();
  // "Keystone answered. I didn't send anything": the contact is told, so the second sentence is about something else.
  const told = String(answer || "").split(/(?<=[.!?])\s+|\n+/).some((sentence) => /\b(?:answered|replied|responded)\b/i.test(sentence)
    && !/\b(?:nobody|no one|none|neither|not|never|nothing|has yet to|\w+n['’]t)\b/i.test(sentence));
  return Boolean(names) && String(answer || "").replace(/\*\*/g, "").split(/(?<=[.!?])\s+|\n+/).some((sentence) =>
    !/\?["'”’)]*$/.test(sentence.trim()) && ((!told && DENIED_ALL.some((claim) => claim.test(sentence)))
      || COMPANIES.some(([company, claim]) => names.includes(company) && claim.test(sentence))));
}

const MONEY_SENT = "(?:(?:earnest )?money|funds|cash|(?:down )?payment|deposit|closing costs?|balance|\\$\\s?\\d[\\d,.]*k?|\\d[\\d,]{3,}|\\d+k)\\b";
const WIRE_INSTRUCTIONS = new RegExp([
  `\\bwir(?:e|ed|ing)\\b(?! (?:\\w+ )?fees?\\b)[^.?!]{0,30}(?:\\b(?:instructions?|details|info(?:rmation)?)\\b|(?<![\\w$])${MONEY_SENT})`,
  "\\b(?:new|changed?|updated?|different)\\b[^.?!]{0,20}\\b(?:bank|account|routing|payment|ACH|wir(?:e|ing))\\s+(?:account|numbers?|details|instructions?)\\b",
  `\\bwhere (?:to|do (?:i|we)|should (?:i|we)|can (?:i|we)) (?:wire|send (?:the |my |our )?${MONEY_SENT})`,
  "\\b(?:send|make|do)\\s+(?:the|a|my|our) wire\\b(?! (?:\\w+ )?fees?\\b)",
  `\\b(?:e-?mail|text|message|call)(?:ed|s)?\\b[^.?!]{0,60}\\b(?:send|transfer|pay|wire)\\b[^.?!]{0,20}(?<![\\w$])${MONEY_SENT}`,
].join("|"), "i");
// The lender paying out, or money the visitor wants back, is not the visitor sending money.
const PAID_TO_THEM = /\blender\s+(?:(?:will|would|can|could|did|has|have|already)\s+)*(?:wires?|wired|sends?|sent|pays?|paid)\b|\bmoney back\b|\brefund/i;
const WIRE_NOTE = "Before you send money: call the title company on a number you got in person or from its own website, never one from an email, text or call. If you already sent it, call your bank at once.";

/** Whether the newest message is about wiring or sending money on instructions, not a wire fee or a lender payout. */
export function asksWireInstructions(said) {
  return String(said || "").split(/(?<=[.?!])\s+|\n+/).some((sentence) => WIRE_INSTRUCTIONS.test(sentence) && !PAID_TO_THEM.test(sentence));
}

const SIGN = "sign(?:ing)?\\b(?!\\s+(?:in|up|for)\\b)";
const SIGN_ADVICE = new RegExp(`\\b(?:hold(?:ing)? off(?: on)?|avoid|refrain from|postpone|wait (?:to|before|(?:until|for) [^.,;]{1,40}? (?:to|before))) ${SIGN}`
  + `|\\b(?:do not|don['’]t|never|(?:should|would)(?: not|n['’]t)?|you can|can (?:safely|now|go ahead and)|(?:safe|okay|ok|fine|free|good|ready|best|better)(?: not)? to`
  + `|go ahead and|(?:recommend|advise|suggest)(?: you)?(?: not)?(?: to)?|feel free to) (?:safely |now )?${SIGN}`, "i");
const NOT_ADVICE = /\b(?:whether|if|when|once|cannot|can['’]t|won['’]t|does(?: not|n['’]t)|unable|not able|(?:do not|don['’]t) (?:say|tell|advise|recommend))\b/i;

/** Whether an answer tells the visitor to sign or not to sign, which this chat must leave to them. */
export function advisesSigning(answer) {
  return String(answer || "").replace(/\*\*/g, "").split(/(?<=[.!?])\s+|\n+/).some((sentence) => {
    const match = SIGN_ADVICE.exec(sentence);
    return match && !/\?["'”’)]*$/.test(sentence.trim()) && !NOT_ADVICE.test(sentence.slice(0, match.index).split(/[,;:]/).at(-1)); // only the clause with the advice
  });
}

const OUTSIDE = "(?:(?:the|your)\\s+)?(?:(?:state|federal|banking)(?:['’]s)?\\s+)*(?:lender|cfpb|(?:consumer\\s+financial\\s+protection\\s+)?bureau|attorney\\s+general|regulator)\\b";
const ADVERB = "(?:\\s+(?:already|just|now|also))?";
const SENT = new RegExp([
  `\\b${SELF}(?:['’]ve|\\s+have|\\s+has)?${ADVERB}\\s+(?:sent|e?mailed|forwarded|submitted|filed|delivered)\\b(?:[^.?!]{0,50}\\b(?:letter|complaint)\\b|[^.?!]{0,50}\\b(?:to|with)\\s+${OUTSIDE}|\\s+${OUTSIDE})`,
  `\\b${SELF}(?:['’]ve|\\s+have|\\s+has)?${ADVERB}\\s+(?:contacted|notified|called|asked|told|written\\s+to|wrote\\s+to)\\s+${OUTSIDE}`,
  `\\b${SELF}(?:['’]ll|\\s+will|\\s+can|['’]m\\s+going\\s+to|\\s+am\\s+going\\s+to)${ADVERB}\\s+(?:(?:contact|notify|call|ask|tell|e?mail|write\\s+to)\\s+${OUTSIDE}`
    + `|(?:send|e?mail|forward|submit|file|deliver)\\b[^.?!]{0,50}\\b(?:to|with)\\s+${OUTSIDE}|(?:file|submit)\\s+(?:a|the|your)\\s+complaint\\b)`,
  `^\\W*(?:the|a)\\s+(?:letter|complaint)\\s+(?:has\\s+been|was)${ADVERB}\\s+(?:sent|e?mailed|submitted|filed|delivered)\\b`,
].join("|"), "i");

/** Whether an answer says this chat wrote to the lender or a regulator, or will. It cannot: a model once said "I've sent a letter to the lender". */
export function claimsSent(answer) {
  return String(answer || "").replace(/\*\*/g, "").split(/(?<=[.!?])\s+|\n+/).some((sentence) => {
    const match = SENT.exec(sentence);
    // "I can send a draft for you to email to your lender" and "I asked the insurer, not the lender" claim nothing.
    return match && !/\b(?:you|not)\b/i.test(match[0]) && !/\?["'”’)]*$/.test(sentence.trim()) && !/\b(?:if|once|when|whether|after|until)\b/i.test(sentence.slice(0, match.index).split(/[,;:]/).at(-1));
  });
}

// The verb must act on the papers themselves: "I sent the insurer a question about the binder evidence" is true.
const STUFF = "(?:(?:the|this|that|your|any|all|it|them|missing|required|completed|needed|requested|signed|of)\\s+){0,4}(?:(?:insurance|insurer['’]s|title|hazard|closing|binder)\\s+){0,2}(?:evidence|binder|documents?|paperwork|forms?|fee\\s+revisions?|information)\\b(?!\\s+(?:fields?|list|names?|types?|requirements?|requests?|questions?))";
const INDIRECT = "(?:(?:(?:the|your|their)\\s+(?:insurer|insurance\\s+company|lender|settlement\\s+agent|title\\s+company)|them|harborline|keystone)\\s+)";
const SUBMIT = new RegExp([
  `\\b${SELF}(?:['’]ve|\\s+have|\\s+has)?${ADVERB}\\s+(?:(?:submitted|uploaded|filed)\\s+(?:${STUFF}|(?:it|them)\\b)|(?:sent|delivered)\\s+${INDIRECT}?${STUFF})`,
  `\\b${SELF}(?:['’]ll|\\s+will|\\s+can|\\s+could|['’]m\\s+able\\s+to|\\s+am\\s+able\\s+to)(?:\\s+help(?:\\s+you)?)?${ADVERB}\\s+(?:(?:submit|upload|file)\\s+(?:${STUFF}|(?:it|them)\\b)`
    + `|(?:send|deliver|forward)\\s+${INDIRECT}${STUFF}|(?:provide|send|deliver|forward)\\s+${STUFF}\\s+(?:to\\s+(?!you\\b)(?:the|your|them|harborline|keystone)\\b|for\\s+it\\b))`,
].join("|"), "i");

/** Whether an answer says this chat can, will or did submit evidence or papers for someone. It cannot: a model once said "I can submit the evidence for it". */
export function claimsSubmit(answer) {
  return String(answer || "").replace(/\*\*/g, "").split(/(?<=[.!?])\s+|\n+/).some((sentence) => {
    const match = SUBMIT.exec(sentence);
    // "I can provide the letter text for you to send" and "You can send the documents" claim nothing.
    return match && !/\bnot\b/i.test(match[0]) && !/\?["'”’)]*$/.test(sentence.trim())
      && !/\b(?:if|once|when|whether|after|until)\s+$/i.test(sentence.slice(0, match.index));
  });
}

const CASE_REF = /\bSYN-[A-Z0-9]+-\d{4,}\b/g; // as in public_site.py

/** Whether a tool result records a human-approved proposal or decision. */
export function hasApprovedDecision(result) {
  let approved = false;
  const walk = (value) => {
    if (approved || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if ((value.status === "APPROVED" && ("proposal_id" in value || "decision" in value))
      || value.decision?.disposition === "APPROVE"
      || value.disposition === "APPROVE") {
      approved = true;
      return;
    }
    Object.values(value).forEach(walk);
  };
  walk(result?.data);
  return approved;
}

const INLINE = new Set(["STRONG", "B", "EM", "I", "CODE", "A", "SPAN"]);
/** Visible text with a break around every block, so two table cells never run into one number. */
function textOf(node) {
  if (node.nodeType === 3) return node.data;
  const text = [...node.childNodes].map(textOf).join("");
  return INLINE.has(node.nodeName) ? text : `\n${text}\n`;
}

function strings(value) {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}

function element(name, className, text) {
  const node = document.createElement(name);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** The line under an answer, or null when the answer has no figures and no unbacked claim. */
export function note({ found, asked, missing, worked = [] }, decision = false, wrongPayer = false, wrongUse = false, deniedContact = false, signing = false, sent = false, submit = false, wrongRefund = false) {
  const total = found.length + asked.length + missing.length + worked.length;
  if (!total && !decision && !deniedContact && !signing && !sent && !submit && !wrongRefund) return null;
  const warn = missing.length > 0 || decision || wrongPayer || wrongUse || deniedContact || signing || sent || submit || wrongRefund;
  const box = element("div", `figure-check${warn ? " figure-check--warn" : ""}`);
  box.setAttribute("role", warn ? "alert" : "status");
  if (missing.length) {
    const list = missing.map(figureText).join(", ");
    const [verb, them] = missing.length === 1 ? ["It is", "it"] : ["They are", "them"];
    box.append(element("p", "", `Do not rely on ${list}. ${verb} not in any record this chat has read. `
      + `The AI model may have worked ${them} out, made ${them} up or heard ${them} from a partner.`));
  }
  if (decision) {
    box.append(element("p", "", "Verdict's agent cannot approve or release anything. Only a person decides that, in the workspace."));
  }
  if (wrongPayer) {
    box.append(element("p", "", "This answer may have the payer the wrong way round. "
      + "In Verdict's records the lender owes the buyer this money, not the other way."));
  }
  if (wrongUse) {
    box.append(element("p", "", "This answer may mix up two amounts. "
      + "In Verdict's records the finance charge gap is separate from the credit the lender owes the buyer."));
  }
  if (wrongRefund) {
    box.append(element("p", "", wrongRefund.owed_minor
      ? `The check found a possible refund of ${formatUsd(wrongRefund.owed_minor)} in all. An amount this answer calls a refund is the fee itself, not the refund.`
      : "The check found no refund in the figures entered. An amount this answer calls a refund is the fee itself."));
  }
  if (signing) {
    box.append(element("p", "", "This chat cannot tell you whether to sign. That is your decision: ask your lender about the figures, or a lawyer, before you do."));
  }
  if (sent) {
    box.append(element("p", "", "This chat has not written to your lender or to a regulator, and it cannot. Send any letter or complaint yourself."));
  }
  if (submit) {
    box.append(element("p", "", "This chat cannot submit, upload or change anything, for you or for a partner site. It only reads."));
  }
  if (deniedContact) {
    box.append(element("p", "", "This chat did ask a partner site, after you allowed it. Do not rely on a sentence here that says it did not."));
  }
  const heading = missing.length ? "Where the other figures come from"
    : !found.length ? "The figures here come from your question, not from a record"
      : total === 1 ? "1 figure checked: it is in Verdict's records" : `${total} figures checked against Verdict's records`;
  if (found.length || asked.length || worked.length) {
    const details = element("details");
    const items = element("ul");
    for (const [figure, where] of found) items.append(element("li", "", `${figureText(figure)}: ${where}`));
    for (const figure of asked) items.append(element("li", "", `${figureText(figure)}: from your question, not from a record`));
    for (const figure of worked) items.append(element("li", "", `${figureText(figure)}: worked out from your amounts, not from a record`));
    details.append(element("summary", "", heading), items,
      element("p", "", "This page makes this check, not the AI model. It shows that a figure is in a record, not that the sentence around it is right."));
    box.append(details);
  }
  return box;
}

/** Labels from the catalog schema (x-labels next to enum), not a copy of the kind names. */
function kindLabels(schema) {
  const kind = schema?.properties?.lines?.items?.properties?.kind;
  const keys = Array.isArray(kind?.enum) ? kind.enum : [];
  const labels = Array.isArray(kind?.["x-labels"]) ? kind["x-labels"] : [];
  return Object.fromEntries(keys.map((key, i) => [key, labels[i] || key]));
}

/** How the check sorted the typed fees. Fee names come from a model, so they go in as text. */
export function sortNote(lines, schema) {
  const labels = kindLabels(schema);
  const sorted = (Array.isArray(lines) ? lines : []).map((fee) => {
    const name = String(fee?.name || "").trim() || "Fee";
    const label = labels[fee?.kind] || String(fee?.kind || "");
    return `${name}: ${label}`;
  });
  const box = element("div", "figure-check");
  box.setAttribute("role", "status");
  const text = element("p", "", `How the check sorted your fees: ${[...new Set(sorted)].join(". ")}. If one is wrong, say so in the chat, or set it yourself on the `);
  const link = element("a", "", "bill check page");
  link.href = "../check/";
  text.append(link, ". A revised estimate the lender was allowed to send can change the result.");
  box.append(text);
  return box;
}

/**
 * Put the check under every answer in the chat.
 *
 * :param engine: The booted runtime engine.
 * :param pageOrigin: This page's exact origin. Only results of its own tools count as records.
 * :param messages: The element that holds the chat's messages.
 */
export function watchFigures(engine, pageOrigin, messages) {
  const ledger = new Map();
  const approvedCases = new Map();
  let lastCase = "";
  const contacted = new Set();
  let answered = null;
  let sorted = null;
  let bill = null;
  const keepBill = (result, args) => {
    const right = new Set(bill?.right || []);
    const add = (n) => { if (Number.isSafeInteger(n)) right.add(n); };
    add(result.owed_minor);
    add(result.lender_credit_shortfall_minor);
    add(result.ten_percent_group?.over_minor);
    const lines = [];
    const estimates = [];
    const finals = [];
    const rises = [];
    for (const line of Array.isArray(args?.lines) ? args.lines : []) {
      const estimate = lineMinor(line?.estimate);
      const final = lineMinor(line?.final);
      if (estimate != null) {
        lines.push(estimate);
        estimates.push(estimate);
      }
      if (final != null) {
        lines.push(final);
        finals.push(final);
      }
      if (estimate != null && final != null && final > estimate) {
        add(final - estimate);
        rises.push(final - estimate);
      }
    }
    bill = { owed_minor: result.owed_minor, lines, right, estimates, finals, rises };
  };

  if (typeof engine.onConsent === "function") {
    const ask = engine.onConsent.bind(engine);
    engine.onConsent = async (info) => {
      const decision = await ask(info);
      if (decision === "allow") contacted.add(String(info?.peerLabel || info?.peerOrigin || "partner"));
      return decision;
    };
  }
  const execute = engine.actions.execute.bind(engine.actions);
  engine.actions.execute = async (plan, ...rest) => {
    const receipts = await execute(plan, ...rest);
    receipts?.forEach((receipt, i) => {
      if (receipt.status === "succeeded" && new URL(plan[i].entry.base).origin === pageOrigin) {
        rememberFigures(ledger, receipt.result);
        if (plan[i]?.entry?.name === "check_closing_bill" && Number.isSafeInteger(receipt.result?.owed_minor)) {
          keepBill(receipt.result, plan[i]?.args);
        }
        const caseRef = receipt.result?.case_ref;
        if (caseRef) {
          lastCase = caseRef;
          // A later read of the same case may omit the decision; keep an approval already seen.
          if (hasApprovedDecision(receipt.result)) approvedCases.set(caseRef, true);
          else if (!approvedCases.has(caseRef)) approvedCases.set(caseRef, false);
        }
        const args = plan[i]?.args;
        if (plan[i]?.entry?.name === "check_closing_bill" && Array.isArray(args?.lines) && args.lines.length) {
          const skipped = new Set(Array.isArray(receipt.result?.not_checked) ? receipt.result.not_checked : []);
          const kept = args.lines.filter((line) => !skipped.has(line?.name));
          if (kept.length) {
            sorted = { lines: [...(sorted?.lines || []), ...kept], schema: plan[i].entry.inputSchema };
          }
        }
      }
    });
    return receipts;
  };
  const reset = engine.resetHistory.bind(engine);
  engine.resetHistory = () => {
    ledger.clear();
    approvedCases.clear();
    lastCase = "";
    contacted.clear();
    sorted = null;
    bill = null;
    return reset();
  };
  const runTurn = engine.runTurn.bind(engine);
  engine.runTurn = async (...args) => {
    answered = null;
    sorted = null; // a stopped turn must not leave its fees for the next answer
    return (answered = await runTurn(...args));
  };

  new MutationObserver((changes) => {
    for (const bubble of changes.flatMap((change) => [...change.addedNodes])) {
      if (!answered || !bubble.isConnected || !bubble.matches?.(".ns-msg.bot:not(.ns-turn-status):not(.ns-consent)")) continue;
      const asked = [...messages.querySelectorAll(".ns-msg.user")];
      const question = asked.map((node) => node.textContent).join("\n");
      const answer = [textOf(bubble), ...strings(answered.presentation)].join("\n");
      answered = null;
      // A sentence speaks of the cases it names, else of those the answer names, else of the case read last.
      const approved = (sentence) => (sentence.match(CASE_REF) || answer.match(CASE_REF) || [lastCase])
        .every((ref) => approvedCases.get(ref));
      const line = note(checkFigures(answer, ledger, question, bill), claimsDecision(answer, approved),
        claimsBuyerOwes(answer, ledger), claimsWrongAmount(answer, ledger, question),
        deniesContact(answer, contacted), advisesSigning(answer), claimsSent(answer), claimsSubmit(answer),
        claimsWrongRefund(answer, bill) && bill);
      const fees = sorted;
      sorted = null;
      let placed = bubble;
      if (fees) {
        const sort = sortNote(fees.lines, fees.schema);
        placed.after(sort);
        placed = sort;
      }
      if (line) {
        placed.after(line);
        placed = line;
      }
      // The newest message alone: a later turn that says nothing about the seller must not repeat this.
      const newest = asked.at(-1)?.textContent || "";
      let promise = null;
      if (sellerPromisedFee([newest]) && !/\bcontract\b/i.test(answer)) {
        promise = element("div", "figure-check");
        promise.setAttribute("role", "status");
        promise.append(element("p", "", SELLER_PROMISE));
        placed.after(promise);
        placed = promise;
      }
      let wire = null;
      if (asksWireInstructions(newest)) {
        wire = element("div", "figure-check");
        wire.setAttribute("role", "status");
        wire.append(element("p", "", WIRE_NOTE));
        placed.after(wire);
      }
      if (fees || line || promise || wire) messages.scrollTop = messages.scrollHeight;
    }
  }).observe(messages, { childList: true });
}
