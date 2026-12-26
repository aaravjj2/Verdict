/* The operational case frame: identity, status, one action, case-state
 * disclosure and tabs. Pure presentation; the screen owns state and routing. */
import {
  comp, esc, findingHeadline, understated, plainMoney, percent, plural, readinessLabel,
  shortDate, tabRow, titleCase, toneFor,
} from "../core.js";
import { journeyMarkup, nextActionView, stageCopy } from "../guidance.js";
import { actionLabel } from "../presentation.js";
import { actionControl, opsFrame } from "./investigation-summary.js";

export const TABS = [["examine", "Examination"], ["agent", "Agent Review"], ["documents", "Documents"], ["requests", "Requests"], ["correction", "Correction"], ["history", "History"]];

const statusCopy = (readiness) => ({
  HELD: "Held for correction",
  REVIEW_READY: "Ready for independent confirmation",
  READY_FOR_EXTERNAL_REVIEW: "Ready for external review",
  INCOMPLETE: "Incomplete",
  COLLECTING: "Collecting documents",
  EVALUATING: "Checking documents",
}[readiness] || readinessLabel(readiness));

export function frame(data, tab) {
  const { loan, evaluation, findings, tasks, proposals, audit } = data;
  if (loan.readiness === "COMPARISON_ONLY") return comparisonFrame(loan);
  const amounts = evaluation?.amounts || {};
  const apr = evaluation?.apr || {};
  const blocking = findings.filter((finding) => finding.blocking);
  const ledger = comp === "ledger";
  const workflow = loan.workflow || {};
  const next = nextActionView(workflow);
  const journey = journeyMarkup(loan, evaluation, proposals);
  const held = loan.readiness === "HELD" || blocking.length > 0;
  const blockingCount = blocking.length;
  const heldReason = evaluation?.held_reason;
  const heldVerb = blockingCount === 1 ? "remains" : "remain";
  const others = Math.max(0, blocking.length - 1);
  const blockingCopy = blocking.length
    ? `${findingHeadline(blocking[0], loan).replace(/\.$/, "")}.${others ? ` ${plural(others, "other blocking finding")} ${others === 1 ? "remains" : "remain"}.` : ""}`
    : "";
  const heldCopy = heldReason === "BLOCKING_FINDINGS" && blockingCopy
    ? blockingCopy
    : heldReason && !/^[A-Z0-9_]+$/.test(heldReason)
      ? heldReason
      : `${plural(blockingCount, "fee difference")} ${heldVerb} on version ${loan.version}.`;
  const why = !evaluation?.evaluation_id
    ? loan.readiness_reason === "NO_EVALUATION_FOR_CURRENT_VERSION"
      ? "New evidence created this version; the server is reassessing it. Run reconciliation again when it is ready."
      : "No reconciliation exists yet. Upload the Closing Disclosure to evaluate this version."
    : held
      ? heldCopy
      : `${loan.readiness === "READY_FOR_EXTERNAL_REVIEW" ? "All blocking findings are cleared. External review is the next step." : "No blocking finding remains on this version."}`;
  const counts = {
    examine: blockingCount || null,
    requests: tasks.length || null,
    correction: proposals.length || null,
    history: audit.length || null,
  };
  const tabs = TABS.map(([id, label]) => [id, label, counts[id]]);

  const figures = `
    <div class="case-figures">
      <div class="cf"><span>Required cure</span><strong class="num">${esc(plainMoney(amounts.trid_cure_minor))}</strong><small>Server computation</small></div>
      <div class="cf"><span>Cure credit recorded</span><strong class="num">${esc(plainMoney(loan.snapshot?.cure_credit_minor))}</strong><small>Applied on this version</small></div>
      <div class="cf${amounts.trid_cure_shortfall_minor ? " cf--bad" : ""}"><span>Shortfall</span><strong class="num">${esc(plainMoney(amounts.trid_cure_shortfall_minor))}</strong><small>${amounts.trid_cure_shortfall_minor == null ? "Awaiting reconciliation" : amounts.trid_cure_shortfall_minor > 0 ? "Needs a correction" : "Covered"}</small></div>
      <div class="cf${amounts.finance_charge_understatement_minor ? " cf--bad" : ""}"><span>Finance-charge understatement</span><strong class="num">${esc(plainMoney(amounts.finance_charge_understatement_minor))}</strong><small>Separate from the fee cure</small></div>
      <div class="cf"><span>APR disclosed / computed</span><strong class="num num--sm">${esc(percent(apr.original_pct))} / ${esc(percent(apr.computed_pct))}</strong><small>Δ ${esc(String(apr.delta_pp ?? "—"))} pp</small></div>
    </div>`;

  if (ledger) {
    return `<div class="page inv inv--l">
      <header class="l-folio"><p>Case examination · ${esc(loan.external_ref || "")}</p><p>Version ${esc(loan.version)} · ${esc(evaluation?.evaluation_id || "no evaluation")}</p></header>
      <header class="case-head case-head--l">
        <div class="case-head__main">
          <p class="kicker">${esc(titleCase(loan.product_type || ""))} · closing ${esc(shortDate(loan.closing_date))}</p>
          <h1>${esc(loan.external_ref || "Closing file")}</h1>
          <p class="case-head__why">${esc(why)}</p>
        </div>
        <aside class="case-head__stamp">
          <span class="stamp stamp--${esc(toneFor(loan.readiness))}">${esc(statusCopy(loan.readiness))}</span>
          <p class="fine">Release ${loan.release_allowed ? "allowed" : "not allowed"} by this system · funding happens elsewhere</p>
          <p class="fine">Stage: ${esc(stageCopy(workflow.stage, workflow) || "not reported")}</p>
        </aside>
      </header>
      ${figures}
      ${nextStep(next, loan)}
      ${journey}
      ${tabRow(tabs, tab, `#/loans/${esc(loan.loan_id)}`)}
      <div id="inv-body" data-tab="${esc(tab)}"></div>
    </div>`;
  }

  const requested = tasks.some(t => t.kind === "INSURANCE_BINDER" && t.state === "INVITED");
  const missingBinder = blocking.some(f => f.rule_id === "HAZARD_INSURANCE");
  // Name each blocker once. The three money/binder causes get their specific
  // wording, every other blocker is named by its own headline so the sentence
  // never claims a count it does not enumerate.
  const named = [];
  const covered = new Set();
  if (amounts.trid_cure_shortfall_minor) {
    covered.add("TRID_CURE");
    named.push(`${plainMoney(amounts.trid_cure_shortfall_minor)} credit still due`);
  }
  if (understated(blocking.find((f) => f.rule_id === "FINANCE_CHARGE"))) {
    covered.add("FINANCE_CHARGE");
    named.push(`${plainMoney(amounts.finance_charge_understatement_minor)} finance charge understated (separate)`);
  }
  if (missingBinder) {
    covered.add("HAZARD_INSURANCE");
    named.push(requested ? "waiting for insurance binder" : "insurance binder missing");
  }
  const items = [...named, ...blocking
    .filter((f) => !covered.has(f.rule_id))
    .map((f) => findingHeadline(f, loan).replace(/\.$/, ""))
    .filter(Boolean)];
  const namedCap = 3;
  const reason = blocking.length
    ? (items.length
      ? (items.length <= namedCap
        ? `${plural(blockingCount, "blocking finding")}: ${items.join(", ")}.`
        : `Blocking findings include: ${items.slice(0, namedCap).join(", ")}.`)
      : blockingCopy)
    : why;
  return opsFrame({ loan, evaluation, proposals, why: reason, next, journey, tabs, tab });
}

/* No figures, findings or closing steps: the documents and the way back to their comparison are the case. */
function comparisonFrame(loan) {
  return `<div class="page inv">
    <header class="i-head">
      <div class="i-head__copy"><p class="kicker">Verdict Verify · comparison only</p>
        <h1>${esc(loan.external_ref || "Comparison case")}</h1>
        <p class="lede">This case only compares uploaded documents. It has no closing checks, and nothing is asked of anyone.</p></div>
      <div class="i-head__act"><a class="btn btn--primary" href="#/verify/${esc(loan.loan_id)}">Open comparison</a></div>
    </header>
    <div id="inv-body" data-tab="documents"></div>
  </div>`;
}

function nextStep(next, loan) {
  if (!next.raw) {
    return `<section class="next-step" aria-label="Current stage">
      <div><span class="next-step__k">Current stage</span><strong class="next-step__label">${esc(stageCopy(next.stage, loan.workflow) || "Case in preparation")}</strong>
        <p class="next-step__hint">${esc(next.hint)}</p></div>
      <div class="next-step__act">${next.owner ? `<span class="next-step__owner">Responsible · ${esc(titleCase(next.owner))}</span>` : ""}</div>
    </section>`;
  }
  let control = `<span class="next-step__owner">${next.actionable ? "Yours to take" : next.owner ? `Waiting on ${esc(titleCase(next.owner))}` : "No further action is assigned"}</span>`;
  if (next.actionable) {
    control = actionControl(next, loan, { primary: true });
  } else if (next.raw === "DECIDE_PROPOSAL") {
    control = `<a class="btn" href="#/approvals">Independent approval</a>`;
  }
  return `<section class="next-step" aria-label="Next required action">
    <div><span class="next-step__k">Next required action</span><strong class="next-step__label">${esc(actionLabel(next.raw))}</strong>
      <p class="next-step__hint">${esc(next.hint)}</p></div>
    <div class="next-step__act">${control}</div>
  </section>`;
}

