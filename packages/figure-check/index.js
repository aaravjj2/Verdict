// Checks currency amounts and rates in an answer against figures recorded from tool results.

const nameOf = (key) => key.replace(/_(minor|pct|pp)$/, "").replace(/_/g, " ");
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

// Blank each match so later patterns do not read it again.
const PATTERNS = [
  [new RegExp(`(€|£|\\b(?:${FOREIGN_RE})\\b)\\s?(\\d[\\d,]*(?:\\.\\d+)?)(?:\\s?(k|thousand|m|million)\\b)?`, "gi"), (unit, n, scale) => foreign(unit, number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [new RegExp(`(\\d[\\d,]*(?:\\.\\d+)?)(?:\\s?(k|thousand|m|million)\\b)?\\s*(€|£|(?:${FOREIGN_RE})\\b)`, "gi"), (n, scale, unit) => foreign(unit, number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [/(?:US\$|USD|\$)\s?[-−]?(\d[\d,]*(?:\.\d+)?)(?:\s?(k|thousand|m|million)\b)?/gi, (n, scale) => cents(number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [/(\d[\d,]*(?:\.\d+)?)(?:\s?(k|thousand|m|million)\b)?\s*USD\b/gi, (n, scale) => cents(number(n) * 100 * (SCALE[scale?.toLowerCase()] || 1))],
  [/(\d[\d,]*(?:\.\d+)?)\s*(?:minor units?|cents?\b|¢)/gi, (n) => cents(number(n))],
  [/_minor\W{1,5}(\d+)/gi, (n) => cents(number(n))],
  [/(\d[\d,]*(?:\.\d+)?)\s*(?:(?:US )?dollars?|bucks?)\b/gi, (n) => cents(number(n) * 100)],
  [/(\d+(?:\.\d+)?)\s?(?:%|per ?cent\b|percentage points?\b|pp\b)/gi, (n) => pct(n)],
  // Require 100+ when no unit is given so bare rates like "6.50 to 6.87%" are skipped.
  [/(?<![A-Za-z\d.,])((?:\d{3,}|\d{1,3}(?:,\d{3})+)\.\d{2})(?![\d]|\.\d|\s?(?:%|per ?cent\b|percentage points?\b|pp\b))/gi, (n) => cents(number(n) * 100)],
];

function formatUsd(amount) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return null;
  const neg = amount < 0;
  const abs = Math.round(Math.abs(amount));
  const dollars = Math.floor(abs / 100).toLocaleString("en-US");
  const rem = String(abs % 100).padStart(2, "0");
  return `${neg ? "-" : ""}$${dollars}.${rem}`;
}

/** Distinct figures in a text, as "usd:<cents>", "eur:<cents>", "gbp:<cents>", or "pct:<rate>". */
export function figuresIn(text) {
  const found = new Set();
  let rest = String(text || "");
  for (const [pattern, toFigure] of PATTERNS) {
    rest = rest.replace(pattern, (_all, ...groups) => {
      const figure = toFigure(...groups);
      if (figure) found.add(figure);
      return " ";
    });
  }
  return [...found];
}

/** Format a figure key as readable text. */
export function figureText(figure) {
  const [kind, raw] = figure.split(":");
  const value = Number(raw);
  if (kind === "usd") return formatUsd(value);
  if (kind === "pct") return `${value}%`;
  const formatted = (value / 100).toLocaleString("en-US", value % 100 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : {});
  return SYMBOLS[kind] ? `${SYMBOLS[kind]}${formatted}` : `${kind.toUpperCase()} ${formatted}`;
}

/**
 * Record every amount and rate in one tool result.
 *
 * Walks result.data when "data" is present on result (so { data: null } records nothing),
 * or result itself for flat objects.
 */
export function rememberFigures(ledger, result) {
  if (!result || typeof result !== "object") return;
  const hasData = "data" in result;
  const source = result.case_ref || result.source || "record";
  const add = (figure, kind, meaning) => {
    if (!ledger.has(figure)) ledger.set(figure, new Map());
    const sources = ledger.get(figure);
    if (!sources.has(source)) sources.set(source, { names: new Set(), checks: new Set() });
    sources.get(source)[kind].add(meaning);
  };
  const walk = (value) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const check = value.rule_id ? String(value.rule_id) : null;
    for (const [key, item] of Object.entries(value)) {
      if (item && typeof item === "object") walk(item);
      else if (/_minor$/.test(key) && Number.isSafeInteger(item)) {
        if (check) add(cents(item), "checks", check);
        else add(cents(item), "names", nameOf(key));
      } else if (/_(pct|pp)$/.test(key) && item != null && Number.isFinite(Number(item))) {
        add(rate(item), "names", nameOf(key));
      } else if (check && /^(summary|message)$/.test(key)) {
        // Check sentences may state whole minor units without a currency symbol.
        for (const figure of figuresIn(item)) add(figure, "checks", check);
        for (const [amount] of String(item).matchAll(/(?<![\d.])\d+(?![\d.]*\d|\s?%|\s?pp\b)/g)) add(cents(Number(amount)), "checks", check);
      }
    }
  };
  walk(hasData ? result.data : result);
}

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

function placesOf(sources) {
  return [...sources].map(([source, { names, checks }]) => (names.size
    ? `${[...names].join(", ")} in ${source}`
    : `part of a check in ${source} (${[...checks].join(", ")})`)).join("; ");
}

/**
 * Sort the figures in an answer into found, asked, and missing relative to ledger.
 *
 * Returns { found: [[figure, where]], asked: [figure], missing: [figure] }.
 */
export function checkFigures(answer, ledger, question = "") {
  const typed = new Set(figuresIn(question));
  const out = { found: [], asked: [], missing: [] };
  for (const figure of figuresIn(answer)) {
    if (!/^(?:usd|pct):/.test(figure)) {
      out.missing.push(figure);
      continue;
    }
    const exact = ledger.has(figure) ? figure : roundedFrom(figure, ledger);
    if (exact) out.found.push([figure, `${exact === figure ? "" : `rounded from ${figureText(exact)}, `}${placesOf(ledger.get(exact))}`]);
    else out[typed.has(figure) ? "asked" : "missing"].push(figure);
  }
  return out;
}
