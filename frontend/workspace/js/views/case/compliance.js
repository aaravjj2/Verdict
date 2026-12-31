import { h, mount, money, signedMoney, pct, pill, section, table, titleCase, when, mono, shortHash, toast, dialog, field, kv, tech } from "../../dom.js";
import { errorState, loading } from "../../states.js";
import { newKey } from "../../api.js";
import { buildFeeComparisonRows, classifyFinding, explainFeeDiscrepancies } from "../ledger-model.js";

const PATH_LABEL = {
  cure_credit_minor: "Refund credited to the borrower", "disclosures.cd.disclosed.apr_pct": "APR shown on the disclosure",
  "disclosures.cd.disclosed.finance_charge_minor": "Finance charge shown on the disclosure", "disclosures.cd.disclosed.amount_financed_minor": "Amount financed shown on the disclosure",
};
export function changeLabel(path) {
  if (PATH_LABEL[path]) return PATH_LABEL[path];
  const m = /^disclosures\.cd\.fees\.(\w+)\.amount_minor$/.exec(path);
  return m ? `CD fee · ${titleCase(m[1])}` : path;
}
export function changeValue(path, v) {
  if (v === null || v === undefined) return "—";
  if (path.endsWith("apr_pct")) return `${v}%`;
  if (path.endsWith("_minor")) return money(v);
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** Shared server-derived fee discrepancy and cure attribution summary. */
export function discrepancyBreakdown(loan, evaluation) {
  const d = explainFeeDiscrepancies(loan, evaluation);
  if (!d.hasEvaluation) return null;
  const rows = [
    ["Zero-tolerance increases", money(d.zeroToleranceMinor)],
    ["10% bucket excess", money(d.tenPercentExcessMinor)],
    ["Required TRID cure", h("strong", {}, money(d.requiredCureMinor))],
    ["Committed cure credit", money(d.committedCureMinor)],
    ["Remaining shortfall", h("strong", { class: d.shortfallMinor ? "t-block" : "t-ok" }, money(d.shortfallMinor))],
    ["Separate FC understatement", h("strong", { class: d.fcBlocking ? "t-block" : "t-ok" }, money(d.fcUnderstatementMinor))],
  ];
  const notes = [];
  if (d.increasedCount || d.decreasedCount || d.undisclosedOnLeCount) {
    notes.push(`${d.increasedCount} fee increase(s), ${d.decreasedCount} decrease(s)${d.undisclosedOnLeCount ? `, ${d.undisclosedOnLeCount} not disclosed on LE` : ""}.`);
  }
  if (d.cureSatisfied && d.curedCount) {
    notes.push(`Cure credit satisfies the required tolerance cure; ${d.curedCount} underlying fee breach(es) remain recorded as cured non-blocking facts.`);
  }
  notes.push("Finance-charge understatement is a separate disclosure accuracy check and is never netted into the TRID tolerance cure.");

  return h("div", { class: "discrepancy-box" },
    h("h3", { class: "mini" }, "Fee discrepancy & cure attribution"),
    kv(rows),
    h("p", { class: "hint" }, notes.join(" ")));
}

export async function render({ api, me, loan, panel, loanId, reload, setBusy, go }) {
  if (!loan.latest_evaluation_id) {
    const canRun = loan.allowed_actions.includes("RUN_EVALUATION");
    mount(panel, h("div", { class: "state state-empty" },
      h("h2", {}, loan.readiness_reason === "DISCLOSURE_HOLD" ? "Waiting for the latest disclosure" : "The checks haven't been run on this version yet"),
      h("p", {}, loan.blocking_reasons[0]?.message || "The deterministic arbiter has not evaluated this version yet."),
      canRun ? h("button", { type: "button", class: "btn btn-primary", onclick: runEval }, `Run the checks (version ${loan.version})`) : null));
    return;
  }
  mount(panel, loading("Loading evaluation"));
  let ev, history;
  try {
    [ev, history] = await Promise.all([api.evaluation(loan.latest_evaluation_id), api.evaluations(loanId)]);
  } catch (err) { mount(panel, errorState(err, () => reload())); return; }

  const f = Object.fromEntries(ev.findings.map((x) => [x.rule_id, x]));
  const cure = f.TRID_CURE?.intermediates || {};
  const fc = f.FINANCE_CHARGE;
  const apr = ev.apr || {};
  const shortfall = ev.amounts.trid_cure_shortfall_minor ?? cure.shortfall_minor;
  const canPropose = loan.allowed_actions.includes("PROPOSE_CORRECTION");

  mount(panel,
    h("div", { class: "eval-head" },
      h("div", {}, pill(ev.status), " ", h("span", {}, `Evaluation of version ${ev.loan_version}`), ev.is_current ? null : h("span", { class: "pill pill-warn" }, "Not current")),
      tech(h("div", { class: "hint" }, `Rule pack ${ev.rule_pack_id} · ${ev.engine_version} · as of ${ev.as_of} · result `, mono(shortHash(ev.result_hash, 12), ev.result_hash)))),
    h("div", { class: "action-row review-actions" },
      canPropose ? h("button", { type: "button", class: "btn btn-primary", onclick: proposeCorrection }, "Propose the fix") : null,
      me.actions.includes("evaluation.run") ? h("button", { type: "button", class: "btn", onclick: runEval }, "Run the checks again (version " + loan.version + ")") : null,
      h("p", { class: "hint" }, "A different approver must review any proposal before changes are committed.")),
    examination(loan, ev.findings),
    h("div", { class: "figures" },
      figure(shortfall == null ? "Refund owed to the borrower (cure)"
        : shortfall ? "Refund still owed to the borrower (cure)" : "Tolerance cure credited to the borrower",
      money(ev.amounts.trid_cure_minor),
        `${money(cure.zero_tolerance_minor)} from fees that couldn't change + ${money(cure.ten_percent_excess_minor)} over the 10% allowance`,
        shortfall ? "block" : "ok", shortfall == null ? "" : shortfall ? "Still owed " + money(shortfall) : "Fully credited"),
      figure("Finance charge understated by", money(ev.amounts.finance_charge_understatement_minor),
        "The disclosure shows less borrowing cost than the real amount. Up to $100 is allowed. Separate from the refund.",
        !fc || fc.status === "PASS" ? "ok" : "block", !fc ? "—" : fc.status === "PASS" ? "Within the allowed amount" : fc.status !== "FAIL" ? "Could not be checked"
          : fc.amount_minor > (fc.inputs?.threshold_minor ?? 0) ? "Must be corrected" : "The amount financed must be corrected"),
      figure("APR", `${pct(apr.original_pct)} → ${pct(apr.computed_pct)}`,
        `Shown on the disclosure → recalculated · changed by ${apr.delta_pp ?? "—"} points (1/8 point, or an APR that follows from an accurate finance charge)`, apr.regular_check === "PASS" ? "ok" : "block",
        apr.regular_check ? (apr.regular_check === "PASS" ? "Within the allowed range" : apr.regular_check === "FAIL" ? "Outside the allowed range" : "Could not be checked") : "")),
    discrepancyBreakdown(loan, ev),
    tech(section("Rule-by-rule results", h("div", { class: "findings" }, ev.findings.map(findingCard)))),
    tech(section("Evaluation history", table({ caption: "Evaluations", columns: [
      { label: "Evaluation", render: (e) => mono(e.evaluation_id) },
      { label: "Version", render: (e) => `v${e.loan_version}` },
      { label: "Status", render: (e) => pill(e.status) },
      { label: "Result hash", render: (e) => mono(shortHash(e.result_hash, 12), e.result_hash) },
      { label: "At", render: (e) => when(e.created_at) },
    ], rows: history.items }))));

  async function runEval() {
    try {
      const r = await api.evaluate(loanId, loan.version);
      toast(`Evaluated version ${r.loan_version}: ${titleCase(r.status)}.`, r.status === "HELD" ? "warn" : "ok");
      reload({ quiet: true });
    } catch (err) { toast(err.code === "STALE_VERSION" ? "The loan changed. Refreshing." : err.message, "block"); reload({ quiet: true }); }
  }

  async function proposeCorrection() {
    setBusy(true);
    let preview;
    try { preview = await api.correctionPreview(loanId); } catch (err) { setBusy(false); toast(err.message, "block"); return; }
    if (!preview.suggested_ops.length) { setBusy(false); toast("The arbiter has no correction to propose for this version.", "info"); return; }
    const reason = h("textarea", { class: "input", rows: "2", maxlength: "300" }, "Credit the borrower the refund Verdict calculated and correct the disclosed terms.");
    const pp = preview.policy_preview;
    const choice = await dialog({ title: "Propose the fix", wide: true, body: h("div", {},
      h("p", {}, "These are the exact changes Verdict calculated. Nothing changes until a different person approves them."),
      tech(h("p", { class: "hint" }, `Bound to version ${preview.expected_version} and evaluation `, mono(preview.evaluation_id), ".")),
      changesTable(pp?.changes || []),
      pp && !pp.allowed ? h("div", { class: "notice notice-warn" }, "Policy preview: ", (pp.reasons || []).join(", ")) : null,
      field({ label: "Reason", id: "prop-reason", input: reason })),
    actions: [{ label: "Cancel", value: "cancel" }, { label: "Submit for approval", value: "go", tone: "primary", submit: true }] });
    setBusy(false);
    if (choice !== "go") return;
    try {
      const p = await api.propose(loanId, { action_type: "CORRECTION", expected_version: preview.expected_version, evaluation_id: preview.evaluation_id,
        ops: preview.suggested_ops, reason: reason.value }, newKey("prop"));
      toast("Fix proposed. It now waits for a different person to approve it.", "ok");
      go(`#/loans/${loanId}/proposals`);
    } catch (err) {
      if (err.code === "POLICY_DENIED") toast(`Blocked by policy: ${(err.details.reasons || []).join(", ")}`, "block");
      else toast(err.message, "block");
      reload({ quiet: true });
    }
  }
}

export function changesTable(changes) {
  return table({ caption: "Proposed changes", columns: [
    { label: "Field", render: (c) => changeLabel(c.path) },
    { label: "Before", num: true, render: (c) => changeValue(c.path, c.before) },
    { label: "After", num: true, render: (c) => h("strong", {}, changeValue(c.path, c.after)) },
    { label: "Change", num: true, render: (c) => c.delta_minor !== undefined ? signedMoney(c.delta_minor)
      : (typeof c.before === "number" && typeof c.after === "number" && c.path.endsWith("_minor")) ? signedMoney(c.after - c.before) : "" },
  ], rows: changes, empty: "No changes." });
}

function figure(label, value, detail, tone, status) {
  return h("div", { class: `figure figure-${tone}` }, h("span", { class: "figure-label" }, label), h("strong", { class: "figure-value" }, value),
    h("span", { class: "figure-detail" }, detail), status ? h("span", { class: "figure-status" }, status) : null);
}

export function findingStatus(finding, classification = classifyFinding(finding)) {
  return classification.badge
    ? h("span", { class: "pill pill-" + classification.tone }, classification.badge)
    : pill(finding.status);
}

const FINDING_LABEL = {
  TRID_ZERO: "Zero-tolerance fees", TRID_TEN: "10% tolerance bucket", TRID_CURE: "Tolerance cure",
  FINANCE_CHARGE: "Finance charge", HAZARD_INSURANCE: "Hazard insurance", DTI_SENSITIVITY: "Debt-to-income sensitivity",
};

function examination(loan, findings) {
  const label = (x) => FINDING_LABEL[x.rule_id] || titleCase(x.rule_id);
  const ordered = [
    ...findings.filter((x) => x.blocking),
    ...findings.filter((x) => !x.blocking),
  ];
  const visible = ordered.filter((x) => !["PASS", "NOT_APPLICABLE"].includes(x.status) || x.blocking);
  const inspector = h("div", { class: "finding-inspector", "aria-live": "polite", "aria-atomic": "true" });
  const buttons = visible.map((x) => h("button", {
    type: "button", class: "finding-choice", "aria-pressed": "false", onclick: () => select(x),
  }, h("strong", {}, label(x)), findingStatus(x), x.amount_minor != null ? h("span", { class: "mono" }, money(x.amount_minor)) : null));
  if (visible.length) select(visible[0]);
  else mount(inspector, h("p", { class: "empty-inline" }, "No exception selected. See technical details for individual rule results."));
  const fees = buildFeeComparisonRows(loan);
  const comparison = table({ caption: "Fee amounts recorded on this version", columns: [
    { label: "Fee", render: (r) => [r.label, h("span", { class: "sub" }, "Box " + r.section + " · " + titleCase(r.toleranceCategory))] },
    { label: "LE", num: true, render: (r) => money(r.leMinor) },
    { label: "CD", num: true, render: (r) => money(r.cdMinor) },
    { label: "Change", num: true, render: (r) => r.deltaMinor == null ? "—" : signedMoney(r.deltaMinor) },
  ], rows: [...fees.rows].sort((a, b) => Number(a.deltaMinor === 0) - Number(b.deltaMinor === 0)), empty: "No disclosure fee lines recorded." });

  const choices = section("Findings",
    h("p", { class: "hint" }, ordered.filter((x) => x.blocking).length + " blocking"),
    buttons.length ? h("div", { class: "finding-options", role: "group", "aria-label": "Review a finding" }, buttons)
      : h("p", { class: "empty-inline" }, "No open or historical exceptions in this evaluation."));
  choices.classList.add("examine-findings");
  const feePanel = section("Compare disclosure fees", h("p", { class: "hint" },
    "Loan Estimate (LE) and Closing Disclosure (CD) on loan version " + loan.version + "."), comparison);
  feePanel.classList.add("examine-fees");
  const evidence = section("Finding evidence", inspector,
    h("a", { class: "panel-foot", href: "#/loans/" + encodeURIComponent(loan.loan_id) + "/evidence" }, "Open loan documents"));
  evidence.classList.add("examine-evidence");
  return h("div", { class: "examine-grid" }, choices, evidence, feePanel);

  function select(finding) {
    buttons.forEach((button, i) => button.setAttribute("aria-pressed", String(visible[i] === finding)));
    const classification = classifyFinding(finding);
    const isFinanceCharge = finding.rule_id === "FINANCE_CHARGE"
      && finding.inputs?.disclosed_finance_charge_minor != null
      && finding.intermediates?.computed_finance_charge_minor != null;
    const evidence = isFinanceCharge ? [
      ["Disclosed", money(finding.inputs.disclosed_finance_charge_minor)],
      ["Recalculated", money(finding.intermediates.computed_finance_charge_minor)],
      ["Understatement", money(finding.amount_minor)],
      ...(finding.intermediates.amount_financed_error_minor ? [
        ["Amount financed, disclosed", money(finding.inputs.disclosed_amount_financed_minor)],
        ["Amount financed, recalculated", money(finding.intermediates.amount_financed_minor)],
      ] : []),
    ] : finding.amount_minor != null ? [["Amount", money(finding.amount_minor)]] : [];
    mount(inspector, h("h3", {}, label(finding)), findingStatus(finding, classification),
      isFinanceCharge ? null : h("p", {}, finding.summary),
      evidence.length ? kv(evidence) : null,
      h("h4", { class: "mini" }, "Recorded references"),
      finding.evidence_refs?.length ? h("ul", { class: "evidence-refs" },
        finding.evidence_refs.map((ref) => h("li", {}, String(ref))))
        : h("p", { class: "hint" }, "This rule result has no evidence references."),
      classification.cured ? h("p", { class: "hint" },
        "Historical rule result: Fail. The recorded cure credit covers this breach.") : null);
  }
}

function findingCard(x) {
  const cls = classifyFinding(x);
  return h("details", { class: `finding finding-${cls.tone}` },
    h("summary", {}, findingStatus(x, cls), h("strong", {}, x.rule_id), h("span", { class: "finding-summary" }, x.summary),
      x.amount_minor !== null && x.amount_minor !== undefined ? h("span", { class: "finding-amt" }, money(x.amount_minor)) : null),
    h("div", { class: "finding-body" },
      kv([["Rule result", titleCase(x.status)], ["Severity", titleCase(x.severity)], ["State", titleCase(x.state)], ["Applicability", x.applicability?.reason || "—"],
        ["Rule version", x.rule_version], ["Evidence", x.evidence_refs?.length ? x.evidence_refs.join(", ") : "—"]]),
      h("h3", { class: "mini" }, "Inputs"), h("pre", { class: "json" }, JSON.stringify(x.inputs, null, 2)),
      h("h3", { class: "mini" }, "Intermediates"), h("pre", { class: "json" }, JSON.stringify(x.intermediates, null, 2))));
}
