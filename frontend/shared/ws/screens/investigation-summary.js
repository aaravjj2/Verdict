/* The operational case frame: identity, financial status, one action, the
 * native journey disclosure and the examination tabs. Kept separate from the
 * examination panels so the summary can be read and changed without touching
 * the finding, comparison, evidence or correction code. */
import {
  canCreateLoan, canDecide, esc, plainMoney, percent, shortDate, statusBadge,
  titleCase,
} from "../core.js";
import { stageCopy } from "../guidance.js";
import { actionLabel } from "../presentation.js";

export function actionControl(next, loan, { primary = false } = {}) {
  const cls = primary ? "btn btn--primary" : "btn";
  if (!next.raw) return "";
  if (!next.actionable) {
    if (next.raw === "DECIDE_PROPOSAL") return `<a class="${cls}" href="#/approvals">Independent approval</a>`;
    return next.owner
      ? `<span class="ops-note">Waiting on ${esc(titleCase(next.owner))}</span>`
      : `<span class="ops-note">No further action is assigned</span>`;
  }
  const id = loan.loan_id;
  if (next.raw === "UPLOAD_ARTIFACT" || next.raw === "UPLOAD_CLOSING_DISCLOSURE" || next.raw === "UPLOAD_ARTIFACT_RECOVERY") return `<a class="${cls}" href="#/loans/${esc(id)}/documents">${esc(actionLabel(next.raw))}</a>`;
  if (next.raw === "ENTER_LOAN_ESTIMATE") return `<a class="${cls}" href="#/loans/${esc(id)}/estimate">Enter Loan Estimate</a>`;
  if (next.raw === "DECIDE_PROPOSAL") return `<a class="${cls}" href="#/approvals">${esc(actionLabel(next.raw))}</a>`;
  if (next.raw === "RUN_EVALUATION") return `<button class="${cls}" type="button" data-action="reconcile">${esc(actionLabel(next.raw))}</button>`;
  if (next.raw === "PROPOSE_CORRECTION") return `<button class="${cls}" type="button" data-action="prepare">${esc(actionLabel(next.raw))}</button>`;
  if (next.raw === "REQUEST_EVIDENCE") return `<button class="${cls}" type="button" data-action="request">${esc(actionLabel(next.raw))}</button>`;
  if (next.raw === "PROPOSE_READY_FOR_EXTERNAL_REVIEW") return `<button class="${cls}" type="button" data-action="ready">${esc(actionLabel(next.raw))}</button>`;
  return `<span class="ops-note">${esc(actionLabel(next.raw))}</span>`;
}

export function opsFrame({ loan, evaluation, proposals, why, next, journey, tabs, tab }) {
  const amounts = evaluation?.amounts || {};
  const apr = evaluation?.apr || {};
  const workflow = loan.workflow || {};
  const pending = proposals.some((proposal) => String(proposal.status || "").startsWith("PENDING"));
  const nextState = !next.assigned
    ? "No further action"
    : next.actionable ? "Action required" : next.owner ? `Waiting on ${titleCase(next.owner)}` : "No action assigned to you";

  const path = `#/loans/${esc(loan.loan_id)}/`;
  const counts = Object.fromEntries((tabs || []).map(([id, , count]) => [id, count]));
  const stages = [["Review", "examine", "documents", "agent"], ["Resolve", "correction", "requests"], ["Prove", "history"]];
  const names = {examine:"Findings", documents:"Documents", agent:"Investigation", correction:"Correction", requests:"Evidence requests", history:"Review package"};
  const stepLink = (id) => `<a href="${path}${id}" ${tab === id ? 'aria-current="page"' : ""}>${names[id]}${counts[id] ? ` <small class="step-count">${esc(counts[id])}</small>` : ""}</a>`;
  return `<div class="page inv inv--ops">
    <header class="ops-head" aria-label="Case summary">
      <div class="ops-id">
        <p class="ops-kicker">${esc(titleCase(loan.product_type || ""))} · closing ${esc(shortDate(loan.closing_date))}</p>
        <div class="ops-title"><h1>${esc(loan.external_ref || "Closing file")}</h1>${statusBadge(loan.readiness)}</div>
        <p class="ops-why">${esc(why)}</p>
      </div>
      <div class="ops-figures" aria-label="Current financial status">
        <div class="ops-figure"><span>Required cure</span><strong class="num">${esc(plainMoney(amounts.trid_cure_minor))}</strong></div>
        <div class="ops-figure"><span>Credit recorded</span><strong class="num">${esc(plainMoney(loan.snapshot?.cure_credit_minor))}</strong></div>
        <div class="ops-figure${amounts.trid_cure_shortfall_minor == null ? "" : amounts.trid_cure_shortfall_minor > 0 ? " is-bad" : " is-ok"}"><span>Credit still due</span><strong class="num">${esc(plainMoney(amounts.trid_cure_shortfall_minor))}</strong></div>
        <div class="ops-figure${amounts.finance_charge_understatement_minor ? " is-bad" : ""}"><span>Finance charge understated</span><strong class="num">${esc(plainMoney(amounts.finance_charge_understatement_minor))}</strong></div>
        <div class="ops-figure"><span>APR disclosed</span><strong class="num">${esc(percent(apr.original_pct))}<em>computed ${esc(percent(apr.computed_pct))}</em></strong></div>
      </div>
      <div class="ops-state">
        <div class="ops-state__copy"><span>${esc(stageCopy(workflow.stage, workflow) || loan.readiness)}</span><b>${esc(nextState)}</b></div>
        ${actionControl(next, loan, { primary: true })}
        <div class="ops-utility">
          <span class="live-chip" data-live data-live-state="connecting" aria-live="polite" role="status"><i aria-hidden="true"></i><b>Connecting</b><small>Server events</small></span>
          ${canDecide() && pending ? `<a href="#/approvals">Approvals</a>` : ""}
        </div>
      </div>
    </header>
    <details class="ops-flow">
      <summary><span><b>Case state</b><span>${esc(stageCopy(workflow.stage, workflow) || "In preparation")} · v${esc(loan.version)}</span></span><span class="ops-flow__meta">Details and identifiers</span></summary>
      <div class="ops-flow__body">
        ${journey}
        <p class="ops-flow__release">${esc(loan.release_allowed ? "Release reported as allowed." : "Release stays blocked outside Verdict. No funds are moved here.")} <span>Version ${esc(loan.version)} · ${esc(evaluation?.evaluation_id || "not evaluated")}${evaluation?.calc_receipt_id ? ` · calculation ${esc(evaluation.calc_receipt_id)}` : ""} · LE revision ${esc(loan.snapshot?.disclosures?.le?.revision ?? "—")} · CD revision ${esc(loan.snapshot?.disclosures?.cd?.revision ?? "—")}</span></p>
      </div>
    </details>
    <nav class="case-steps" aria-label="Closing workflow">
      ${stages.map(([label,...ids]) => `<div class="${ids.includes(tab) ? "current" : ""}">
        <a class="step-title" href="${path}${ids[0]}">${label}</a>
        ${ids.map(stepLink).join("")}
      </div>`).join("")}
    </nav>
    <div id="inv-body" data-tab="${esc(tab)}"></div>
  </div>`;
}
