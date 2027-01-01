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
import { closingDate } from "./closing-date.js";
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
    + "Pass changed only if they mention a corrected form: unknown if they did not say what changed, other for fees, dates, names or cash to close. "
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
        description: "Only when a corrected form is mentioned. unknown if they did not say what changed. other for fees, dates, names or cash to close.",
      },
    },
    additionalProperties: false,
  },
  timeoutMs: 20000,
  execute: async (args) => closingDate(asVisitorSaid(args)),
});

const RULE_EXPLAIN_ACTION = Object.freeze({
  name: RULE_EXPLAIN,
  description: "Give the rule in plain words when they ask about fee limits, a revised Loan Estimate, a changed interest rate, a copy of the appraisal, where to complain, whether it is too late after closing, or a lender that refuses or does not answer. Read only.",
  effect: "read",
  inputSchema: {
    type: "object",
    properties: {
      topic: {
        type: "string",
        enum: [...TOPICS],
        description: "fee_limits: which fees may rise, may not rise, may rise 10% together, have no limit, a revised Loan Estimate, or a changed circumstance. "
          + "interest_rate: whether the interest rate may change, or a rate lock. A new wait before closing is check_closing_date instead. "
          + "appraisal_copy: a copy of the appraisal or another written valuation. "
          + "complaint: where to complain, or what to do when the lender refuses or does not answer. "
          + "after_closing: whether it is too late after closing.",
      },
    },
    required: ["topic"],
    additionalProperties: false,
  },
  timeoutMs: 20000,
  execute: async (args) => explainRule(args),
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
const CAME = /\b(?:got|gotten|get|received?|came|come|arrived?|handed|delivered|have|had|picked up|signed)\b/i;

/** A model once called a first form corrected, and the day a form was sent the day it came: the visitor's words decide. */
export function asVisitorSaid({ arrived, sent, closing, changed } = {}) {
  const said = visitorMessages().slice(-2).join("\n");
  if (!said) return { arrived, sent, closing, changed };
  const onlySent = arrived && !sent && SENT.test(said) && !CAME.test(said);
  const told = changed === "unknown" && /\bAPR\b/i.test(said) ? "apr" : changed;
  return { arrived: onlySent ? undefined : arrived, sent: onlySent ? arrived : sent, closing, changed: CORRECTED.test(said) ? told : undefined };
}

/** Drop a closing_date the visitor never gave. */
export function withoutGuessedDate(args) {
  if (!args || typeof args !== "object" || !args.closing_date) return args;
  if (namesDate(visitorMessages().join("\n"), args.closing_date)) return args;
  const { closing_date: _dropped, ...rest } = args;
  return rest;
}

// A wrong guess is wrong by the whole rise: a company the visitor found has no limit, a listed one may rise 10%, a required one not at all.
const WHO_CHOSE = /\b(?:chose|chosen|choose|picked|selected|shopped|hired|myself|ourselves|list|listed|requires?|required|affiliated?|my own (?:title|settlement|escrow|company)|found (?:them|it|the|a|my|our|this))\b/i;
const AMOUNT = /\$\s*\d|\d,\d{3}|(?<!\d)(?!20[2-9]\d(?!\d))\d{3}/;
const TITLE_FEE = /title|settlement|escrow/i;

/**
 * Refuse a check in which the model guessed who chose a company, so that it asks. A message with no amount in it is
 * taken as the visitor's answer, so nobody is asked twice.
 */
export function askWhoChose(args) {
  const latest = visitorMessages().slice(-2);
  // A model once left the name out and filed a title fee as optional, so an unnamed line goes by the visitor's words.
  const guessed = (Array.isArray(args?.lines) ? args.lines : []).find((line) => line?.kind === "own_choice" || line?.kind === "listed"
    || TITLE_FEE.test(line?.name || latest.at(-1) || ""));
  if (!guessed || !latest.length || !AMOUNT.test(latest.at(-1)) || WHO_CHOSE.test(latest.join("\n"))) return;
  throw new Error("Nothing was checked: the visitor has not said who chose the company. Do not guess or give a result. Ask them now: "
    + `for "${guessed.name || "this fee"}", did the lender require that company, was it on the lender's list, or did you find it yourself?`);
}

const PART = "(?:\\$\\s?(?!0+(?:\\.0+)?\\b)\\d|\\b(?:part|portion|half|some)\\b)";
const LENDER_PAID_PART = new RegExp(`\\blender(?:['’]s)?\\s+(?:(?:has|have|had|is|was|also|already|only|will|did|agreed\\s+to)\\s+){0,2}(?:pa(?:y|id|ys|ying)|cover(?:s|ed|ing)?|contribut(?:e|es|ed|ing))\\b(?!\\s+no\\b)[^.?!\\n]{0,60}?${PART}`
  + `|${PART}[^.?!\\n]{0,60}?\\b(?:paid|covered)\\s+by\\s+(?:the|my|our)\\s+lender\\b`, "i");
let askedShare = { text: "", at: 0 };

/**
 * Refuse a check until the visitor has been asked whose share the final amount is, when the lender paid part of a fee: a
 * model once gave a $300 refund on an $800 fee of which the buyer may have paid only the estimated $500. The message
 * after the question is the answer, so nobody is asked twice.
 */
export function askLenderPaid(args) {
  const messages = visitorMessages();
  const text = messages.findLast((message) => LENDER_PAID_PART.test(message));
  if (!text) return args;
  if (askedShare.text === text && messages.length > askedShare.at) {
    return messages.length === askedShare.at + 1 ? withShares(args, text, messages.at(-1)) : args;
  }
  askedShare = { text, at: messages.length };
  throw new Error("Nothing was checked: the visitor said the lender paid part of a fee. Do not guess or give a result. "
    + "Ask them now: is the final amount the whole price, or only what you pay yourself? After their answer, call again with the same amounts.");
}

const dollarsIn = (text) => (text.match(/\$\s?[\d,]+(?:\.\d+)?/g) || []).map(visitorAmount).filter((amount) => amount > 0);

/** Put the buyer's and the lender's part in the line from the visitor's answer: a model got this wrong in both directions. */
function withShares(args, text, answer) {
  const mine = /\bmy (?:own )?(?:part|share|portion|cost)\b|\bI(?:['’]m| am)? (?:\w+ )?(?:pay|paid|paying|owe)\b|\bpay myself\b|\bout of pocket\b/i.test(answer);
  const whole = /\b(?:whole|total|full|entire|altogether|includ\w+)\b/i.test(answer);
  const not = /\bnot\b|n['’]t\b/i.test(answer);
  if (!mine && !whole) {
    throw new Error("Nothing was checked: the answer does not say whose part the final amount is. Say that the result depends on it, give none, and ask the visitor to look at the Paid by Others column for that fee.");
  }
  const buyerOnly = mine !== (not && mine !== whole); // "not the whole price" is the buyer's part, "not what I pay" is the whole price
  const lines = Array.isArray(args?.lines) ? args.lines : [];
  const line = lines.find((item) => visitorAmount(item?.lender_paid) > 0)
    || lines.find((item) => item?.name && text.toLowerCase().includes(item.name.toLowerCase().split(" ")[0])) || (lines.length === 1 ? lines[0] : null);
  // The phrase ends or starts at the "$" of the lender's amount, so read on from there. "Part of" names no amount.
  const phrase = LENDER_PAID_PART.exec(text);
  const at = phrase[0].indexOf("$");
  const paid = at < 0 ? visitorAmount(line?.lender_paid) : dollarsIn(text.slice(phrase.index + at))[0];
  const final = Math.max(...(dollarsIn(answer).length ? dollarsIn(answer) : dollarsIn(text)));
  if (!line || !(paid > 0) || !(final > 0) || (!buyerOnly && final < paid)) {
    throw new Error("Nothing was checked: the lender's part or the final amount is missing. Ask the visitor how much the lender paid and how much they pay themselves.");
  }
  const share = { ...line, final: String(buyerOnly ? final : Math.round((final - paid) * 100) / 100), lender_paid: String(paid) };
  return { ...args, lines: lines.map((item) => (item === line ? share : item)) };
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
    + (TITLE_FEE.test(said) ? " For the title or settlement fee, first ask who chose the company, unless they said." : "");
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

/** Whether a typed credit is a real amount. "0" and "" are not. */
function holdsCredit(value) {
  const text = String(value ?? "").trim();
  if (!text) return false;
  const minor = toMinor(text.replace(/^[−-]/, "").replace(/^\((.*)\)$/, "$1"));
  return !Number.isFinite(minor) || minor !== 0;
}

/**
 * Refuse a check that treats cash to close, or another total, as a fee or a lender credit,
 * or that treats a seller credit as a lender credit. A line named after the seller is always
 * refused. The rest go by the visitor's own words, and do nothing with no document (tests).
 */
export function askWhichFees(args) {
  const lines = Array.isArray(args?.lines) ? args.lines : [];
  if (lines.some((line) => /\bsellers?\b/i.test(line?.name || ""))) throw new Error(SELLER_REFUSAL);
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
    if (withoutSeller !== text || SELLER_PAYS.test(text)) throw new Error(SELLER_REFUSAL);
    throw new Error("Nothing was checked: the visitor named no lender credit. Cash to close is a total, not a fee or a credit. "
      + ASK_FEES);
  }
}

const LOAN_INSURANCE = /\bmortgage insurance\b|\b(?:uf)?mip\b|\bpmi\b|\b(?:funding|guarantee) fee\b/i;

/** Only property insurance has no limit. A model once filed upfront mortgage insurance with it, and missed a $500 refund. */
export function notPrepaid(args) {
  const wrong = (Array.isArray(args?.lines) ? args.lines : []).find((line) => LOAN_INSURANCE.test(line?.name || "")
    && !/escrow|month/i.test(line.name) && ["prepaid", "optional", "own_choice"].includes(line.kind));
  if (wrong) throw new Error(`Nothing was checked: "${wrong.name}" is a required service the buyer could not shop for. Call the tool again at once with kind no_shop for it.`);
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

/** The same result with each amount in cents also written in dollars: a model once turned 12000 into $12.00. */
export function withDollars(value) {
  if (Array.isArray(value)) return value.map(withDollars);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => /_minor$/.test(key) && Number.isSafeInteger(item)
    ? [[key, item], [key.replace(/_minor$/, "_usd"), money(item)]]
    : [[key, withDollars(item)]]));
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
            return withDollars(await SiteActions.request(`/v1/public/cases/${encodeURIComponent(args.case_ref)}/${encodeURIComponent(cap.name)}`));
          }
          askWhichFees(args);
          askWhoChose(args);
          args = askLenderPaid(args);
          notPrepaid(args);
          return withDollars(withRoomLeftReason(withTenPercentReason(withNoLimitReason(await SiteActions.request("/v1/public/bill-check", withoutGuessedDate(args)), args), args)));
        },
      });
    }
    actions.register(DATE_CHECK_ACTION);
    actions.register(RULE_EXPLAIN_ACTION);
  }
}

export const registerActions = SiteActions.registerActions;
