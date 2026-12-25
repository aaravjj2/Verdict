// Checks the amounts in each answer against the records this chat has read.
//
// The agent's tools return exact figures, but the model writes the sentence. It can add two amounts
// that must stay apart, or misquote one. After every answer this page, not the model, looks for each
// dollar amount and rate in what Verdict's server returned and says under the answer where it is from.

import { describeRule, formatUsd } from "./guided.js";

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
const SCALE = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6 };

// Each way an answer may write a figure. A match is blanked out, so no later pattern reads it again.
const PATTERNS = [
  [/(?:US\$|USD|\$)\s?(\d[\d,]*(?:\.\d+)?)(?:\s?(k|thousand|m|million)\b)?/gi, (n, scale) => cents(number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [/(\d[\d,]*(?:\.\d+)?)\s*(?:minor units?|cents?\b|¢)/gi, (n) => cents(number(n))],
  [/_minor\W{1,5}(\d+)/gi, (n) => cents(number(n))],
  [/(\d[\d,]*(?:\.\d+)?)\s*(?:US )?dollars?\b/gi, (n) => cents(number(n) * 100)],
  [/(\d+\.\d+)\s?(?:%|percent\b|percentage points?\b|pp\b)/gi, (n) => rate(n)],
  [/\b(\d{1,3}(?:,\d{3})+\.\d{2})\b/g, (n) => cents(number(n) * 100)],
];

/** The distinct figures in a text, as "usd:<cents>" and "pct:<rate>", in the order the patterns find them. */
export function figuresIn(text) {
  const found = new Set();
  let rest = String(text || "");
  for (const [pattern, toFigure] of PATTERNS) {
    rest = rest.replace(pattern, (_all, value, scale) => {
      found.add(toFigure(value, scale));
      return " ";
    });
  }
  return [...found];
}

/** A figure as a person writes it. */
export function figureText(figure) {
  const value = Number(figure.slice(4));
  return figure.startsWith("usd:") ? formatUsd(value) : `${value}%`;
}

/**
 * Note every amount and rate in one tool result.
 *
 * :param ledger: Map of figure to Map of case to {names, checks}: the fields that hold it, and the
 *     checks whose text mentions it.
 * :param result: What one of Verdict's read tools returned.
 */
export function rememberFigures(ledger, result) {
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
      if (item && typeof item === "object") walk(item);
      else if (/_minor$/.test(key) && Number.isSafeInteger(item)) {
        if (check) add(cents(item), "checks", check);
        else add(cents(item), "names", nameOf(key));
      } else if (/_(pct|pp)$/.test(key) && item != null && Number.isFinite(Number(item))) add(rate(item), "names", nameOf(key));
      else if (check && /^(summary|message)$/.test(key)) {
        // The engine's own sentences give whole cents without a unit: "actual 298000 vs cap 286000".
        for (const figure of figuresIn(item)) add(figure, "checks", check);
        for (const [amount] of String(item).matchAll(/(?<![\d.])\d+(?![\d.]*\d|\s?%|\s?pp\b)/g)) add(cents(Number(amount)), "checks", check);
      }
    }
  };
  walk(result?.data);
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

/**
 * Sort the figures of an answer by where they come from.
 *
 * :param answer: The text the visitor sees.
 * :param ledger: Figures of every record read in this chat.
 * :param question: Everything the visitor typed in this chat.
 * :return: {found: [[figure, where]], asked: [figure], missing: [figure]}
 */
export function checkFigures(answer, ledger, question = "") {
  const typed = new Set(figuresIn(question));
  const out = { found: [], asked: [], missing: [] };
  for (const figure of figuresIn(answer)) {
    const exact = ledger.has(figure) ? figure : roundedFrom(figure, ledger);
    if (exact) out.found.push([figure, `${exact === figure ? "" : `rounded from ${figureText(exact)}, `}${placesOf(ledger.get(exact))}`]);
    else out[typed.has(figure) ? "asked" : "missing"].push(figure);
  }
  return out;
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

/** The line under an answer, or null when the answer has no figures. */
function note({ found, asked, missing }) {
  const total = found.length + asked.length + missing.length;
  if (!total) return null;
  const box = element("div", `figure-check${missing.length ? " figure-check--warn" : ""}`);
  box.setAttribute("role", missing.length ? "alert" : "status");
  if (missing.length) {
    const list = missing.map(figureText).join(", ");
    const [verb, them] = missing.length === 1 ? ["It is", "it"] : ["They are", "them"];
    box.append(element("p", "", `Do not rely on ${list}. ${verb} not in any record this chat has read. `
      + `The AI model may have worked ${them} out, made ${them} up or heard ${them} from a partner.`));
  }
  const heading = missing.length ? "Where the other figures come from"
    : !found.length ? "The figures here come from your question, not from a record"
      : total === 1 ? "1 figure checked: it is in Verdict's records" : `${total} figures checked against Verdict's records`;
  if (found.length || asked.length) {
    const details = element("details");
    const items = element("ul");
    for (const [figure, where] of found) items.append(element("li", "", `${figureText(figure)}: ${where}`));
    for (const figure of asked) items.append(element("li", "", `${figureText(figure)}: from your question, not from a record`));
    details.append(element("summary", "", heading), items,
      element("p", "", "This page makes this check, not the AI model. It shows that a figure is in a record, not that the sentence around it is right."));
    box.append(details);
  }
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
  let answered = null;

  const execute = engine.actions.execute.bind(engine.actions);
  engine.actions.execute = async (plan, ...rest) => {
    const receipts = await execute(plan, ...rest);
    receipts?.forEach((receipt, i) => {
      if (receipt.status === "succeeded" && new URL(plan[i].entry.base).origin === pageOrigin) rememberFigures(ledger, receipt.result);
    });
    return receipts;
  };
  const reset = engine.resetHistory.bind(engine);
  engine.resetHistory = () => {
    ledger.clear();
    return reset();
  };
  const runTurn = engine.runTurn.bind(engine);
  engine.runTurn = async (...args) => {
    answered = null;
    return (answered = await runTurn(...args));
  };

  new MutationObserver((changes) => {
    for (const bubble of changes.flatMap((change) => [...change.addedNodes])) {
      if (!answered || !bubble.isConnected || !bubble.matches?.(".ns-msg.bot:not(.ns-turn-status):not(.ns-consent)")) continue;
      const question = [...messages.querySelectorAll(".ns-msg.user")].map((node) => node.textContent).join("\n");
      const answer = [textOf(bubble), ...strings(answered.presentation)].join("\n");
      answered = null;
      const line = note(checkFigures(answer, ledger, question));
      if (line) {
        bubble.after(line);
        messages.scrollTop = messages.scrollHeight;
      }
    }
  }).observe(messages, { childList: true });
}
