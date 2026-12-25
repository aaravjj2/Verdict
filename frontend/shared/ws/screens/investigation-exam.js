/* Pure renderers for the examination tab: finding index and scrub, comparison
 * table and server arithmetic panels, evidence/calculation inspector, and the
 * examination composition. The screen owns state, routing and event wiring. */
import {
  badge, canDecide, comp, esc, feeRows, findingHeadline, understated, percent, plainMoney,
  plural, relatedTask, roleName, signedMoney, shortDate, titleCase, toneFor,
} from "../core.js";
import { actionLabel, taskName } from "../presentation.js";
import { headerRequestControl, nextActionView } from "../guidance.js";

const RULE_TITLE = {
  TRID_ZERO: "Zero-tolerance fees",
  TRID_TEN: "Ten-percent cumulative tolerance",
  TRID_CURE: "Total tolerance cure",
  APR_REGULAR: "APR accuracy",
  FINANCE_CHARGE: "Finance charge",
  HAZARD_INSURANCE: "Hazard insurance",
  DTI_SENSITIVITY: "Debt-to-income sensitivity",
};

export const ruleTitle = (rule) => RULE_TITLE[rule] || titleCase(String(rule || "Finding").replace(/_/g, " "));

/* Which comparison the center pane shows: the selected finding's own lines, or every fee on both
 * documents. The reader's choice survives live repaints and finding changes. */
let examView = "finding";
export const setExamView = (view) => { examView = view === "fees" ? "fees" : "finding"; };

/* Which finding examines a fee, by the server's own tolerance category on the document. Used only to
 * link a ledger row to its finding; no amount is derived from it. */
const CATEGORY_RULE = { ZERO: "TRID_ZERO", TEN_PERCENT: "TRID_TEN" };
const categoryCopy = (value) => String(value || "—").replace(/_/g, " ").toLowerCase();

/* How a fee differs between the two documents, by equality only. */
function feeChange(row) {
  if (!row.le && row.cd) return { code: "new", label: "New on CD" };
  if (row.le && !row.cd) return { code: "removed", label: "Not on CD" };
  if (row.le.amount_minor !== row.cd.amount_minor) return { code: "changed", label: "Differs" };
  const moved = ["tolerance_category", "section", "provider_choice", "payer"].filter((field) => row.le[field] !== row.cd[field]);
  return moved.length ? { code: "changed", label: `${categoryCopy(moved[0])} changed` } : { code: "same", label: "Unchanged" };
}

/* The artifact a disclosure came from, when the server recorded one. */
function sourceArtifact(data, doc) {
  if (!doc?.source_artifact_id) return null;
  return (data.artifacts || []).find((artifact) => artifact.artifact_id === doc.source_artifact_id) || { artifact_id: doc.source_artifact_id, sha256: doc.source_sha256 };
}

function findingButton(data, finding, selected) {
  const index = data.findings.indexOf(finding);
  const historical = ["RESOLVED", "SUPERSEDED", "CLOSED"].includes(String(finding.state || "").toUpperCase());
  return `<button type="button" class="finding${finding.finding_id === selected ? " is-selected" : ""}${historical ? " is-historical" : ""}" data-finding="${esc(finding.finding_id)}" aria-pressed="${finding.finding_id === selected}">
    <span class="finding__n">${String(index + 1).padStart(2, "0")}</span>
    <span class="finding__body">
      <span class="finding__rule">${esc(ruleTitle(finding.rule_id))}</span>
      <span class="finding__sum">${esc(findingHeadline(finding, data.loan))}</span>
      ${historical ? `<span class="finding__state">${esc(titleCase(finding.state))} · kept in the record</span>` : ""}
    </span>
    <span class="finding__right">
      ${badge(finding.status, toneFor(finding.status))}
      <b class="num">${finding.amount_minor ? esc(signedMoney(finding.amount_minor)) : "—"}</b>
    </span>
  </button>`;
}

function findingIndex(data, selected) {
  const current = data.findings;
  const blocking = current.filter((finding) => finding.blocking);
  const openNonBlocking = current.filter((finding) => !finding.blocking && finding.status === "FAIL");
  const clear = current.filter((finding) => !finding.blocking && finding.status !== "FAIL");
  const group = (label, items, tone = "") => `<div class="finding-group${tone ? ` finding-group--${tone}` : ""}"><span>${esc(label)}</span><span>${esc(plural(items.length, "finding"))}</span></div>
    ${items.map((finding) => findingButton(data, finding, selected)).join("")}`;
  return `<div class="finding-index" role="group" aria-label="Findings, grouped by current effect">
    ${blocking.length ? group("Currently blocking", blocking) : `<div class="finding-group"><span>Currently blocking</span><span>None</span></div>`}
    ${openNonBlocking.length ? group("Open, not blocking", openNonBlocking, "history") : ""}
    ${clear.length ? group("Clear on this version", clear) : ""}
  </div>`;
}

/* A compact mobile switcher. It mirrors the full index below the evidence and
 * lets a reader change finding without losing the table's position. */
function findingScrub(data, selected) {
  return `<nav class="finding-scrub" aria-label="Findings in this examination">${data.findings.map((finding, index) => `
    <button type="button"${finding.finding_id === selected ? ' class="is-selected"' : ""} data-finding="${esc(finding.finding_id)}" aria-pressed="${finding.finding_id === selected}">
      <span>${String(index + 1).padStart(2, "0")}</span><b>${esc(ruleTitle(finding.rule_id))}</b><i class="finding-scrub__dot finding-scrub__dot--${esc(String(finding.status).toLowerCase())}" aria-hidden="true"></i>
    </button>`).join("")}</nav>`;
}

export function selectedFinding(data, selected) {
  return data.findings.find((finding) => finding.finding_id === selected) || data.findings[0] || null;
}

function comparisonTable(data, finding) {
  const lines = finding.intermediates?.lines || [];
  const fees = feeRows(data.loan);
  const byKey = new Map(fees.map((fee) => [fee.key, fee]));
  if (!lines.length) return aggregatePanel(finding, data) || regulatoryPanel(data, finding);
  const total = finding.intermediates?.total_excess_minor;
  const leRevision = data.loan.snapshot?.disclosures?.le?.revision;
  const cdRevision = data.loan.snapshot?.disclosures?.cd?.revision;
  const leColumn = leRevision != null ? `LE · rev ${leRevision}` : "Loan Estimate";
  const cdColumn = cdRevision != null ? `CD · rev ${cdRevision}` : "Closing Disclosure";
  return `<div class="compare">
    <table class="dt dt--compare">
      <caption class="sr-only">Loan Estimate against Closing Disclosure for ${esc(ruleTitle(finding.rule_id))}</caption>
      <thead><tr><th>Fee</th><th class="num">${esc(leColumn)}</th><th class="num">${esc(cdColumn)}</th><th class="num">Movement</th><th>Tolerance</th></tr></thead>
      <tbody>${lines.map((line) => {
        const fee = byKey.get(line.fee_key);
        const change = fee ? feeChange(fee) : { code: "same" };
        return `<tr class="${line.excess_minor ? "is-moved" : ""}" data-fee-key="${esc(line.fee_key)}" tabindex="0">
          <td data-label="Fee"><span class="fee-label" title="${esc(line.fee_key)}">${esc(fee?.label || line.fee_key)}</span>
            <span class="fine">Section ${esc(fee?.section || "—")}${change.code !== "same" ? ` <b class="chg-mark chg-mark--${esc(change.code)}">${esc(change.label)}</b>` : ""}</span></td>
          <td data-label="${esc(leColumn)}" class="num">${esc(plainMoney(line.baseline_minor))}</td>
          <td data-label="${esc(cdColumn)}" class="num">${esc(plainMoney(line.actual_minor))}</td>
          <td data-label="Movement" class="num ${line.excess_minor ? "num--bad" : "num--ok"}">${esc(line.excess_minor ? signedMoney(line.excess_minor) : "0.00")}</td>
          <td data-label="Tolerance">${esc(fee?.tolerance?.replace(/_/g, " ").toLowerCase() || "—")}</td>
        </tr>`;
      }).join("")}
        <tr class="compare__total"><td data-label="Total">Total excess in this category</td>
          <td class="num" data-label="${esc(leColumn)}">—</td><td class="num" data-label="${esc(cdColumn)}">—</td>
          <td class="num ${total ? "num--bad" : ""}" data-label="Movement">${esc(total ? signedMoney(total) : plainMoney(0))}</td>
          <td data-label="Tolerance">${esc(finding.status === "PASS" ? "Within tolerance" : "Exceeds tolerance")}</td></tr>
      </tbody>
    </table>
    <p class="fine">Both columns, the movement and the category total are server outputs for version ${esc(data.loan.version)}.
      Movement is the excess in this tolerance category; the interface does not recompute it. Select a row to find its evidence.</p>
  </div>`;
}

/* Every fee on both documents, aligned by fee key. The change mark is equality only; the excess
 * column is the server's own line where an examination produced one, and blank where none did. */
function feeLedger(data, finding) {
  const rows = feeRows(data.loan);
  const lines = new Map();
  for (const item of data.findings) {
    for (const line of item.intermediates?.lines || []) if (!lines.has(line.fee_key)) lines.set(line.fee_key, { ...line, finding: item });
  }
  const byRule = new Map(data.findings.map((item) => [item.rule_id, item]));
  const changed = rows.filter((row) => feeChange(row).code !== "same").length;
  const docs = data.loan.snapshot?.disclosures || {};
  return `<div class="compare compare--ledger">
    <p class="ledger-sum">${esc(plural(rows.length, "fee"))} across both documents · <b>${esc(plural(changed, "difference"))}</b> between LE rev ${esc(docs.le?.revision ?? "—")} and CD rev ${esc(docs.cd?.revision ?? "—")}</p>
    <table class="dt dt--compare dt--ledger">
      <caption class="sr-only">Every fee on the Loan Estimate and the Closing Disclosure</caption>
      <thead><tr><th>Fee · tolerance</th><th class="num">LE rev ${esc(docs.le?.revision ?? "—")}</th><th class="num">CD rev ${esc(docs.cd?.revision ?? "—")}</th><th>Entries</th><th class="num">Excess</th></tr></thead>
      <tbody>${rows.map((row) => {
        const change = feeChange(row);
        const line = lines.get(row.key);
        const examiner = line?.finding || byRule.get(CATEGORY_RULE[row.cd?.tolerance_category || row.tolerance]);
        const linked = examiner && finding && examiner.finding_id === finding.finding_id;
        return `<tr class="${[change.code !== "same" ? "is-changed" : "", line?.excess_minor ? "is-moved" : "", linked ? "is-linked" : ""].filter(Boolean).join(" ")}"
            data-fee-key="${esc(row.key)}"${examiner ? ` data-finding="${esc(examiner.finding_id)}" tabindex="0" title="Select ${esc(ruleTitle(examiner.rule_id))}"` : ""}>
          <td data-label="Fee"><span class="fee-label" title="${esc(row.key)}">${esc(row.cd?.label || row.label)}</span><span class="fine">${esc(categoryCopy(row.cd?.tolerance_category || row.tolerance))} · section ${esc(row.cd?.section || row.section || "—")}</span></td>
          <td data-label="LE" class="num">${row.le ? esc(plainMoney(row.le.amount_minor)) : `<span class="quiet">not disclosed</span>`}</td>
          <td data-label="CD" class="num">${row.cd ? esc(plainMoney(row.cd.amount_minor)) : `<span class="quiet">not disclosed</span>`}</td>
          <td data-label="Entries"><span class="chg-mark chg-mark--${esc(change.code)}">${esc(change.label)}</span></td>
          <td data-label="Excess" class="num ${line?.excess_minor ? "num--bad" : ""}">${line ? esc(line.excess_minor ? signedMoney(line.excess_minor) : plainMoney(0)) : examiner?.rule_id === "TRID_TEN" ? `<span class="quiet">in aggregate</span>` : `<span class="quiet">—</span>`}</td>
        </tr>`;
      }).join("")}</tbody>
    </table>
    <p class="fine">Amounts are the two documents on version ${esc(data.loan.version)}. "Entries" only reports whether the two documents agree;
      the excess is the server's line for the finding that examines the fee. Ten-percent fees are tested together, so their excess is shown on that finding, not per fee.
      Select a row to open its finding.</p>
  </div>`;
}

/* The server's own arithmetic, step by step. Every figure below is an intermediate the engine
 * returned; the sentences only name what each figure is. */
function explainSteps(finding, data) {
  const detail = finding.intermediates || {};
  const accuracy = data.evaluation?.regulatory_accuracy || {};
  let steps = [];
  if (finding.rule_id === "TRID_ZERO" && detail.lines) {
    steps = detail.lines.map((line) => line.excess_minor
      ? `${feeLabel(data, line.fee_key)}: estimated ${plainMoney(line.baseline_minor)}, disclosed ${plainMoney(line.actual_minor)}. Zero tolerance allows no increase, so the excess is ${signedMoney(line.excess_minor)}.`
      : line.actual_minor === line.baseline_minor
        ? `${feeLabel(data, line.fee_key)}: ${plainMoney(line.baseline_minor)} on both documents. No excess.`
        : `${feeLabel(data, line.fee_key)}: estimated ${plainMoney(line.baseline_minor)}, disclosed ${plainMoney(line.actual_minor)}. A decrease is no excess, and it does not offset an increase elsewhere.`);
    steps.push(`Category excess, as the server totals it: ${plainMoney(detail.total_excess_minor)}.`);
  } else if (finding.rule_id === "TRID_TEN" && detail.actual_total_minor != null) {
    const left = (detail.estimates_not_charged || []).map((key) => feeLabel(data, key)).join(", ");
    steps = [
      `Baseline: the ten-percent fees on the Loan Estimate total ${plainMoney(detail.baseline_total_minor)}.${left ? ` Estimated but not charged on the Closing Disclosure, so left out: ${left}.` : ""}`,
      `Cap: baseline plus ${Math.round(Number(detail.tolerance) * 100)}% is ${plainMoney(Number(detail.cap_minor_unrounded))}.`,
      `Disclosed: the same fees on the Closing Disclosure total ${plainMoney(detail.actual_total_minor)}.`,
      `Excess over the cap: ${signedMoney(detail.excess_minor)}. Rounding: ${detail.rounding || "as reported"}.`,
    ];
  } else if (finding.rule_id === "TRID_CURE" && detail.required_cure_minor != null) {
    steps = [
      `Zero-tolerance excess: ${plainMoney(detail.zero_tolerance_minor)}.`,
      `Ten-percent excess: ${plainMoney(detail.ten_percent_excess_minor)}.`,
      `Required cure, both together: ${plainMoney(detail.required_cure_minor)}.`,
      `Cure credit recorded on version ${data.loan.version}: ${plainMoney(data.loan.snapshot?.cure_credit_minor)}. Outstanding shortfall: ${plainMoney(detail.shortfall_minor)}.`,
    ];
  } else if (finding.rule_id === "APR_REGULAR" && detail.computed_apr_pct) {
    const apr = accuracy.apr || {};
    steps = [
      `The server solved the APR from the payment stream (${detail.solver?.method?.replace(/_/g, " ") || "regular monthly"}, ${detail.solver?.iterations ?? "—"} iterations): ${detail.computed_apr_pct}% (unrounded ${detail.computed_apr_pct_unrounded}).`,
      `Disclosed APR: ${apr.disclosed_pct ?? "—"}%. Difference: ${detail.delta_pp} percentage points.`,
      `Tolerance for a regular transaction: ${detail.tolerance_pp} pp. ${apr.within_tolerance ? "Within tolerance." : "Outside tolerance."} ${apr.consequence || ""}`,
    ];
  } else if (finding.rule_id === "FINANCE_CHARGE" && detail.computed_finance_charge_minor != null) {
    const charge = accuracy.finance_charge || {};
    steps = [
      `Prepaid finance charges (${(detail.prepaid_finance_charge_fees || []).map((key) => feeLabel(data, key)).join(", ")}): ${plainMoney(detail.prepaid_finance_charge_minor)}.`,
      `Amount financed ${plainMoney(detail.amount_financed_minor)}; total of payments ${plainMoney(detail.total_of_payments_minor)}; computed finance charge ${plainMoney(detail.computed_finance_charge_minor)}.`,
      `Disclosed finance charge: ${plainMoney(data.loan.snapshot?.disclosures?.cd?.disclosed?.finance_charge_minor)}. Understatement: ${plainMoney(detail.understatement_minor)}.`,
      `Disclosed amount financed: ${plainMoney(finding.inputs?.disclosed_amount_financed_minor)}.${detail.amount_financed_error_minor ? ` The finance charge does not explain ${plainMoney(detail.amount_financed_error_minor)} of the difference.` : ""}`,
      `Tolerance: ${plainMoney(charge.tolerance_minor)}. ${detail.comparison || ""}. ${charge.consequence || ""}`,
    ];
  } else if (finding.rule_id === "HAZARD_INSURANCE") {
    steps = finding.status === "UNKNOWN"
      ? ["No insurance binder is recorded on this version, so the server cannot decide coverage. A binder requested from the insurer is recorded as untrusted evidence on a new version; reconciliation then decides this check."]
      : [`${finding.summary || "The server decided this check from the recorded binder."}`, detail.integrity ? `Source integrity: ${detail.integrity}. The binder is counterparty evidence, never a committed lender value.` : ""].filter(Boolean);
  }
  if (!steps.length) return "";
  return `<details class="calc-steps"${examView === "finding" ? " open" : ""}>
    <summary>How the server decided this <span>${esc(plural(steps.length, "step"))} · deterministic engine ${esc(data.evaluation?.engine_version || "")}</span></summary>
    <ol>${steps.map((step) => `<li>${esc(step)}</li>`).join("")}</ol>
    <p class="fine">Every figure is an intermediate from evaluation ${esc(data.evaluation?.evaluation_id || "")}; nothing here is recomputed in the browser.</p>
  </details>`;
}

function feeLabel(data, key) {
  return feeRows(data.loan).find((row) => row.key === key)?.cd?.label || feeRows(data.loan).find((row) => row.key === key)?.label || key;
}

/* The documents' own entries for the ten-percent category, beside the server's aggregate. */
function tenPercentFees(data) {
  const rows = feeRows(data.loan).filter((row) => (row.cd?.tolerance_category || row.tolerance) === "TEN_PERCENT");
  if (!rows.length) return "";
  return `<table class="dt mini-calc mini-calc--cat">
    <caption>Fees in this category, as each document states them</caption>
    <thead><tr><th>Fee</th><th class="num">Loan Estimate</th><th class="num">Closing Disclosure</th><th>Entries</th></tr></thead>
    <tbody>${rows.map((row) => { const change = feeChange(row); return `<tr data-fee-key="${esc(row.key)}"><td>${esc(row.cd?.label || row.label)}</td>
      <td class="num">${esc(row.le ? plainMoney(row.le.amount_minor) : "—")}</td><td class="num">${esc(row.cd ? plainMoney(row.cd.amount_minor) : "—")}</td>
      <td><span class="chg-mark chg-mark--${esc(change.code)}">${esc(change.label)}</span></td></tr>`; }).join("")}</tbody>
  </table>`;
}

/* TRID_TEN is deliberately an aggregate test: the server exposes the baseline,
 * cap, actual and excess, but no per-fee lines. Show that arithmetic rather
 * than a table with nothing in it. */
function aggregatePanel(finding, data) {
  const detail = finding.intermediates || {};
  if (finding.rule_id === "TRID_CURE" && detail.required_cure_minor != null) {
    return `<div class="reg reg--aggregate">
      <div class="reg__head">
        <p class="kicker">Cure arithmetic · ${esc(finding.rule_id)}</p>
        <p>The required cure combines the zero-tolerance and ten-percent excesses on this version.</p>
      </div>
      <dl class="reg__grid">
        <div><dt>Zero-tolerance component</dt><dd class="num">${esc(plainMoney(detail.zero_tolerance_minor))}</dd></div>
        <div><dt>Ten-percent component</dt><dd class="num">${esc(plainMoney(detail.ten_percent_excess_minor))}</dd></div>
        <div><dt>Required cure</dt><dd class="num">${esc(plainMoney(detail.required_cure_minor))}</dd></div>
        <div><dt>Credit recorded</dt><dd class="num">${esc(plainMoney(data?.loan?.snapshot?.cure_credit_minor))}</dd></div>
        <div class="reg__bad"><dt>Outstanding shortfall</dt><dd class="num">${esc(plainMoney(detail.shortfall_minor))}</dd></div>
      </dl>
      <p class="reg__consequence">The recorded cure credit leaves ${esc(plainMoney(detail.shortfall_minor))} outstanding on this version.</p>
      <p class="fine">The server reports the cure as arithmetic; no fee-level breakdown is exposed for this check.</p>
    </div>`;
  }
  if (finding.rule_id !== "TRID_TEN" || detail.actual_total_minor == null) return null;
  const cap = Number(detail.cap_minor_unrounded);
  const tolerance = Number(detail.tolerance);
  return `<div class="reg reg--aggregate">
    <div class="reg__head">
      <p class="kicker">Aggregate test · ${esc(finding.rule_id)}</p>
      <p>Each affected fee is compared together against a ${esc(Number.isFinite(tolerance) ? `${Math.round(tolerance * 100)}%` : "10%")} cumulative cap.</p>
    </div>
    <dl class="reg__grid">
      <div><dt>Baseline total</dt><dd class="num">${esc(plainMoney(detail.baseline_total_minor))}</dd></div>
      <div><dt>Allowed cap</dt><dd class="num">${esc(plainMoney(cap))}</dd></div>
      <div><dt>Disclosed total</dt><dd class="num">${esc(plainMoney(detail.actual_total_minor))}</dd></div>
      <div class="reg__bad"><dt>Excess</dt><dd class="num">${esc(signedMoney(detail.excess_minor))}</dd></div>
    </dl>
    <p class="reg__consequence">Disclosed costs total ${esc(plainMoney(detail.actual_total_minor))} against a ${esc(plainMoney(cap))} cap; the excess is ${esc(signedMoney(detail.excess_minor))}.</p>
    ${tenPercentFees(data)}
    <p class="fine">The server evaluates this category in aggregate and exposes no per-fee lines for it. The table lists each document's entries; the totals, cap and excess are the server's.</p>
  </div>`;
}

function regulatoryPanel(data, finding) {
  const accuracy = data.evaluation?.regulatory_accuracy || {};
  const detail = finding.rule_id === "APR_REGULAR" ? accuracy.apr : finding.rule_id === "FINANCE_CHARGE" ? accuracy.finance_charge : null;
  const summary = finding.rule_id === "FINANCE_CHARGE" && finding.status === "FAIL" && !understated(finding) ? `${findingHeadline(finding, data.loan)}.`
    : detail?.understatement_minor != null
    ? `The disclosed finance charge understates the server's computed amount by ${plainMoney(detail.understatement_minor)}.`
    : finding.summary || "The server reported this check without a fee line calculation.";
  return `<div class="reg">
    <div class="reg__head">
      <p class="kicker">Regulatory check · ${esc(finding.rule_id)}</p>
      <p>${esc(summary)}</p>
    </div>
    ${detail ? `<dl class="reg__grid">
      ${detail.disclosed_pct != null ? `<div><dt>Disclosed</dt><dd class="num">${esc(percent(detail.disclosed_pct))}</dd></div>` : ""}
      ${detail.computed_pct != null ? `<div><dt>Computed</dt><dd class="num">${esc(percent(detail.computed_pct))}</dd></div>` : ""}
      ${detail.delta_pp != null ? `<div><dt>Difference</dt><dd class="num">${esc(String(detail.delta_pp))} pp</dd></div>` : ""}
      ${detail.tolerance_pp != null ? `<div><dt>Tolerance</dt><dd class="num">${esc(String(detail.tolerance_pp))} pp</dd></div>` : ""}
      ${detail.understatement_minor != null ? `<div><dt>Understatement</dt><dd class="num">${esc(plainMoney(detail.understatement_minor))}</dd></div>` : ""}
      ${detail.tolerance_minor != null ? `<div><dt>Tolerance</dt><dd class="num">${esc(plainMoney(detail.tolerance_minor))}</dd></div>` : ""}
      ${detail.disclosed_minor != null ? `<div><dt>Disclosed finance charge</dt><dd class="num">${esc(plainMoney(detail.disclosed_minor))}</dd></div>` : ""}
      ${detail.computed_minor != null ? `<div><dt>Computed finance charge</dt><dd class="num">${esc(plainMoney(detail.computed_minor))}</dd></div>` : ""}
    </dl>
    <p class="reg__consequence">${esc(detail.consequence || "")}</p>
    ${(detail.citations || []).length ? `<p class="fine mono">${esc(detail.citations.join(" · "))}</p>` : ""}`
      : `<p class="quiet">No further structured detail is exposed for this finding. Its summary and applicability are shown; the interface does not invent a calculation.</p>`}
  </div>`;
}

export function evidenceBlock(data, finding) {
  const rows = (finding.evidence_refs || []).map((ref) => {
    const match = /^(cd|le)\.fees\.(.+)$/.exec(ref);
    if (!match) return `<li><p class="mono">${esc(ref)}</p><p class="fine">Server record reference.</p></li>`;
    const doc = data.loan.snapshot?.disclosures?.[match[1]];
    const fee = (doc?.fees || []).find((item) => item.fee_key === match[2]);
    if (!fee) return `<li><p class="mono">${esc(ref)}</p><p class="fine">Referenced entry is not present on the current snapshot.</p></li>`;
    const source = sourceArtifact(data, doc);
    return `<li class="evidence" data-fee-key="${esc(match[2])}">
      <p class="evidence__doc">${match[1] === "cd" ? "Closing Disclosure" : "Loan Estimate"} · revision ${esc(doc?.revision ?? "—")} <span>issued ${esc(shortDate(doc?.issued_on))}</span></p>
      <p class="evidence__label">${esc(fee.label)}</p>
      <dl class="evidence__fields">
        <div><dt>Section</dt><dd>${esc(fee.section || "—")}</dd></div>
        <div><dt>Amount</dt><dd class="num">${esc(plainMoney(fee.amount_minor))}</dd></div>
        <div><dt>Tolerance</dt><dd>${esc(String(fee.tolerance_category || "").replace(/_/g, " ").toLowerCase())}</dd></div>
        <div><dt>Provider</dt><dd>${esc(String(fee.provider_choice || "").replace(/_/g, " ").toLowerCase())}</dd></div>
        <div><dt>Payer</dt><dd>${esc(String(fee.payer || "").toLowerCase())}</dd></div>
        <div><dt>Finance charge</dt><dd>${fee.finance_charge ? "Included" : "Not included"}</dd></div>
      </dl>
      ${source ? `<p class="evidence__src">From upload <a class="mono" href="#/loans/${esc(data.loan.loan_id)}/documents" data-doc-artifact="${esc(source.artifact_id)}">${esc(source.artifact_id)}</a>
        ${source.received_at ? `· received ${esc(shortDate(source.received_at))}` : ""}${source.applied_to_version ? ` · applied as v${esc(source.applied_to_version)}` : ""}
        <span class="mono">sha256 ${esc(String(source.sha256 || "").slice(0, 16))}…</span>
        <button class="linkish" type="button" data-inspect-source="${esc(source.artifact_id)}" data-inspect-ref="${esc(ref)}">Inspect source ↗</button></p>`
        : `<p class="evidence__src">Entered with the case baseline (no uploaded source document).</p>`}
      <p class="fine">Provenance is the document revision, its source upload and the extracted field. The server exposes no page coordinates, so none are drawn.</p>
    </li>`;
  });
  return `<section class="inspect__section">
    <h3>Evidence</h3>
    ${rows.length ? `<ul class="evidence-list">${rows.join("")}</ul>` : `<p class="quiet">No evidence reference is attached to this finding.</p>`}
  </section>`;
}

export function calcBlock(finding, evaluation) {
  const lines = finding.intermediates?.lines || [];
  return `<section class="inspect__section">
    <h3>Calculation</h3>
    <p class="inspect__applic">${esc(finding.applicability?.reason || "Applicability was not reported.")}</p>
    ${lines.length ? `<details class="calc-expl"><summary>How the server composed this <span>${esc(plural(lines.length, "fee line"))}</span></summary>
      <table class="mini-calc"><thead><tr><th>Fee key</th><th class="num">Baseline</th><th class="num">Actual</th><th class="num">Excess</th></tr></thead>
      <tbody>${lines.map((line) => `<tr><td class="mono">${esc(line.fee_key)}</td><td class="num">${esc(plainMoney(line.baseline_minor))}</td>
        <td class="num">${esc(plainMoney(line.actual_minor))}</td><td class="num">${line.excess_minor ? esc(signedMoney(line.excess_minor)) : "0.00"}</td></tr>`).join("")}</tbody></table></details>` : `<p class="fine">${finding.rule_id === "TRID_TEN" ? "This tolerance is evaluated in aggregate; the server exposes no fee-level breakdown." : finding.rule_id === "TRID_CURE" ? "The server reports the cure as arithmetic; no fee-level breakdown is exposed." : "No fee-level calculation is exposed for this check."}</p>`}
    <details class="tech"><summary>Rule and hashes</summary>
      <dl><dt>Rule</dt><dd class="mono">${esc(finding.rule_id)} v${esc(finding.rule_version || "—")}</dd>
        <dt>State</dt><dd>${esc(finding.state || "—")}</dd>
        <dt>Severity</dt><dd>${esc(finding.severity || "—")}</dd>
        <dt>Result hash</dt><dd class="mono">${esc(evaluation?.result_hash || "—")}</dd>
        <dt>Inputs hash</dt><dd class="mono">${esc(evaluation?.inputs_hash || "—")}</dd></dl>
    </details>
  </section>`;
}

/* An approver with no pending proposal: say so, and who acts next when the server names them. */
function nothingToDecide(loan) {
  if (loan.readiness === "READY_FOR_EXTERNAL_REVIEW") return "This case is confirmed for external review. Nothing more is needed here.";
  const next = nextActionView(loan.workflow);
  return `Nothing is waiting for your decision.${next.owner ? ` Next: ${next.label} (${roleName(loan.workflow.responsible_role)}).` : ""}`;
}

function inspectPanel(data, selected, actions, evaluation) {
  const finding = selectedFinding(data, selected);
  if (!finding) return `<aside class="inspect"><p class="quiet">This case has no findings on the current version. Run reconciliation to check the documents.</p></aside>`;
  const task = relatedTask(data.tasks, finding);
  // The case header offers Request evidence only when the action it actually
  // resolves (`next_action` wins over `next_action_for_role`) is that one and
  // this principal may take it. Guard on the same expression, not the role field.
  const headerHasRequest = headerRequestControl(data.loan.workflow);
  const offered = (finding.blocking && actions.prepare) || (actions.request && !headerHasRequest) || actions.ready;

  return `<aside class="inspect" aria-label="Evidence and action for the selected finding">
    <div class="inspect__head">
      <p class="kicker">Selected finding · ${esc(finding.finding_id || "")}</p>
      <h2>${esc(ruleTitle(finding.rule_id))}</h2>
      <div class="inspect__badges">${badge(finding.status, toneFor(finding.status))}${finding.blocking ? badge("Blocking", "bad") : badge("Non-blocking", "mute")}${finding.amount_minor ? `<b class="num">${esc(signedMoney(finding.amount_minor))}</b>` : ""}</div>
      <p>${esc(findingHeadline(finding, data.loan))}</p>
    </div>
    ${evidenceBlock(data, finding)}
    ${calcBlock(finding, evaluation)}
    ${task ? `<section class="inspect__section"><h3>Related request</h3>
      <p><a href="#/loans/${esc(data.loan.loan_id)}/requests">${esc(taskName(task))}</a> · ${badge(titleCase(task.state), toneFor(task.state))}</p>
      <p class="fine">${esc(plural((task.submissions || []).length, "submission"))} · expires ${esc(shortDate(task.expires_at))}</p></section>`
      : `<section class="inspect__section"><h3>Related request</h3><p class="quiet">No counterparty request is attached to this finding.</p></section>`}
    <section class="inspect__section inspect__actions">
      <h3>Next action</h3>
      ${finding.blocking && actions.prepare ? `<button class="btn btn--primary" type="button" data-action="prepare">${esc(actionLabel("PROPOSE_CORRECTION"))}</button>` : ""}
      ${actions.request && !headerHasRequest ? `<button class="btn" type="button" data-action="request">${esc(actionLabel("REQUEST_EVIDENCE"))}</button>` : ""}
      ${actions.ready ? `<button class="btn" type="button" data-action="ready">${esc(actionLabel("PROPOSE_READY_FOR_EXTERNAL_REVIEW"))}</button>` : ""}
      ${actions.decide || actions.pending && canDecide() ? `<a class="btn" href="#/approvals">Open approvals</a>` : ""}
      ${actions.reconcile ? `<button class="btn btn--quiet" type="button" data-action="reconcile">Re-run reconciliation</button>` : ""}
      <div id="action-status" role="status" aria-live="polite"></div>
      <p class="fine">${actions.pending ? (actions.decide ? "A proposal is waiting for your decision." : "A proposal is pending. A different account must decide it.") : actions.actionable ? "You may propose. The server refuses a decision from the proposer." : canDecide() ? esc(nothingToDecide(data.loan)) : offered ? "The case is waiting on someone else. You may still take this step now." : "No action is assigned to this account on this version."}</p>
    </section>
  </aside>`;
}

function viewToggle() {
  const option = (id, label) => `<button type="button" class="seg__b${examView === id ? " is-on" : ""}" data-exam-view="${id}" aria-pressed="${examView === id}">${label}</button>`;
  return `<div class="seg" role="group" aria-label="Comparison shown">${option("finding", "This finding")}${option("fees", "All fees LE ↔ CD")}</div>`;
}

export function examine(data, selected, actions) {
  if (!data.findings.length) {
    return `<section class="panel quiet quiet--box">
      <p>No findings on version ${esc(data.loan.version)}.</p>
      <p class="fine">${data.loan.readiness_reason === "NO_EVALUATION_FOR_CURRENT_VERSION"
        ? "New evidence created this version; the server is reassessing it. Run reconciliation again when it is ready."
        : data.loan.readiness === "COLLECTING" ? "Upload the Closing Disclosure to reconcile this case." : "Reconciliation has not produced findings for the current documents."}</p>
      ${actions.reconcile ? `<button class="btn btn--primary" data-action="reconcile">Run reconciliation</button>` : ""}
    </section>`;
  }
  const finding = selectedFinding(data, selected);
  const lineCount = (finding.intermediates?.lines || []).length;
  const ledger = comp === "ledger";
  if (ledger) {
    return `${findingIndex(data, selected)}
      <section class="exam exam--l">
        <header class="exam__head">
          <p class="kicker">Disclosure examination · version ${esc(data.loan.version)}</p>
          <h2>${esc(ruleTitle(finding.rule_id))}</h2>
          <p>${esc(findingHeadline(finding, data.loan))}</p>
        </header>
        <div class="exam__tools">${viewToggle()}</div>
        ${examView === "fees" ? feeLedger(data, finding) : `${comparisonTable(data, finding)}${explainSteps(finding, data)}`}
      </section>
      ${inspectPanel(data, selected, actions, data.evaluation)}`;
  }
  return `${findingIndex(data, selected)}
    <section class="exam">
      ${findingScrub(data, finding.finding_id)}
      <header class="exam__head">
        <div><p class="kicker">Disclosure examination · version ${esc(data.loan.version)}</p>
          <h2>${esc(examView === "fees" ? "All fees · Loan Estimate and Closing Disclosure" : ruleTitle(finding.rule_id))}</h2></div>
        <div class="exam__tools">${viewToggle()}
          <span class="fine">${esc(examView === "fees" ? `Linked: ${ruleTitle(finding.rule_id)}` : lineCount ? plural(lineCount, "fee line") : finding.rule_id === "TRID_TEN" ? "Aggregate test" : finding.rule_id === "TRID_CURE" ? "Cure arithmetic" : "Regulatory check")}</span>
          <button class="btn btn--quiet exam__evidence" type="button" data-evidence>Evidence &amp; calculation</button></div>
      </header>
      ${examView === "fees" ? feeLedger(data, finding) : `${comparisonTable(data, finding)}${explainSteps(finding, data)}`}
    </section>
    ${inspectPanel(data, selected, actions, data.evaluation)}`;
}

/* ── documents ──────────────────────────────────────────────────────────── */

