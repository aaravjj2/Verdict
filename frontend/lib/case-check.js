const isInt = (value) => (typeof value === "number" && Number.isSafeInteger(value)) || typeof value === "bigint";

/** Format integer cents as USD using BigInt arithmetic so large values never lose precision. */
export function formatCents(minor) {
  let amount;
  if (typeof minor === "bigint") amount = minor;
  else if (typeof minor === "number" && Number.isSafeInteger(minor)) amount = BigInt(minor);
  else return null;
  const neg = amount < 0n;
  const abs = neg ? -amount : amount;
  const dollars = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const cents = (abs % 100n).toString().padStart(2, "0");
  return `${neg ? "-" : ""}$${dollars}.${cents}`;
}

const ERROR_RESULT = Object.freeze({
  state: "error",
  rows: Object.freeze([]),
  note: "The check did not run.",
  link: null,
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Turn an explain_tolerance_findings response into plain-language rows without rule codes or ids. */
export function buildCaseCheck(payload) {
  if (!isPlainObject(payload) || !isPlainObject(payload.data)) return ERROR_RESULT;
  const { data } = payload;
  if (typeof data.evaluation_id !== "string" || !data.evaluation_id) return ERROR_RESULT;
  if (!isPlainObject(data.amounts) || !Array.isArray(data.findings)) return ERROR_RESULT;

  for (const finding of data.findings) {
    if (!isPlainObject(finding) || typeof finding.rule_id !== "string" || typeof finding.status !== "string") {
      return ERROR_RESULT;
    }
  }

  const failing = data.findings.filter((f) => f.status === "FAIL");
  if (failing.length === 0) {
    // Only a check that ran and passed counts: a fee rule that is missing or UNKNOWN says nothing.
    const passed = new Set(data.findings.filter((f) => f.status === "PASS").map((f) => f.rule_id));
    if (!["TRID_ZERO", "TRID_TEN", "TRID_CURE"].every((rule) => passed.has(rule))) return ERROR_RESULT;
    return {
      state: "agreed",
      rows: [],
      note: "The figures agree.",
      link: null,
    };
  }

  const byRule = new Map(failing.map((f) => [f.rule_id, f]));
  const rows = [];

  if (byRule.has("TRID_ZERO")) {
    const value = formatCents(byRule.get("TRID_ZERO").amount_minor);
    if (value === null) return ERROR_RESULT;
    rows.push({ label: "New fee not on the estimate", value });
  }

  if (byRule.has("TRID_TEN")) {
    const value = formatCents(byRule.get("TRID_TEN").amount_minor);
    if (value === null) return ERROR_RESULT;
    rows.push({ label: "Fees raised past their limit", value });
  }

  if (byRule.has("TRID_CURE")) {
    const shortfall = data.amounts.trid_cure_shortfall_minor;
    const value = isInt(shortfall) ? formatCents(shortfall) : null;
    if (value === null) return ERROR_RESULT;
    rows.push({ label: "Lender owes the buyer", value });
  }

  return {
    state: "held",
    rows,
    note: "The file is held until a person decides.",
    link: { label: "Ask the agent why", href: "agent/?ask=held#assistant" },
  };
}
