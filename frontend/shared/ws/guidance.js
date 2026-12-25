/* Human-facing next steps and the case journey.
 *
 * These are labels over the server's workflow projection; they never decide
 * whether an action is allowed. `workflow.actionable_by_me` remains the
 * authority for the button, and the server checks the write again. */

import { actionLabel } from "./presentation.js";

/* One short action vocabulary lives in presentation.js. This module adds only
 * the sentence that explains the server's next step. */
const NEXT = {
  ENTER_LOAN_ESTIMATE: "Record the agreed terms and the estimate that will be the tolerance baseline.",
  UPLOAD_ARTIFACT: "The previous upload was not accepted. Upload the lender's current disclosure for this case.",
  UPLOAD_CLOSING_DISCLOSURE: "The estimate is on the case. Intake the lender's disclosure and let the server process it.",
  RUN_EVALUATION: "Ask the server to compare the Closing Disclosure against the Loan Estimate.",
  REQUEST_EVIDENCE: "Ask a counterparty to confirm only the fields this case permits.",
  PROPOSE_CORRECTION: "Review the server-computed cure and propose the correction against this version.",
  DECIDE_PROPOSAL: "A different account must approve or reject the pending proposal.",
  SUBMIT_EVIDENCE: "The request is with the counterparty. Their submission is recorded as untrusted evidence on a new version; then re-run reconciliation.",
  PROPOSE_READY_FOR_EXTERNAL_REVIEW: "No blocking finding remains. Ask an independent approver to confirm external review.",
  UPLOAD_ARTIFACT_RECOVERY: "The server will identify the accepted record and restore its place in the case.",
};

/* `next_action` + `actionable_by_me` are the recommendation. `allowed_actions`
 * on an evaluation is only the permission set, so it never names a next step. */
/* Who a step waits on, in words an operator uses. Unknown roles fall through unchanged. */
const ROLE_NAME = { insurance_peer: "Insurer", title_peer: "Title agent", org_admin: "Administrator" };

export function nextActionView(workflow = {}) {
  const raw = workflow.next_action || workflow.next_action_for_role || "";
  const role = String(workflow.responsible_role || "").trim().toLowerCase();
  const owner = raw && role && !["none", "n/a", "unassigned", "system"].includes(role) ? (ROLE_NAME[role] || role) : "";
  const hint = NEXT[raw] || (workflow.stage === "INDEPENDENT_APPROVAL"
    ? "The file is with an independent approver. The closer cannot decide it."
    : workflow.stage === "EXTERNAL_REVIEW_READY"
      ? "The file may move to external review. Verdict does not release funds."
      :        "Read the current record before taking the next step.");
  return {
    raw,
    label: actionLabel(raw, raw ? raw.replace(/_/g, " ").toLowerCase() : "No further action is assigned"),
    hint,
    actionable: Boolean(workflow.actionable_by_me && raw),
    owner,
    /* No step means nothing is assigned for the case; a role on its own is not
     * an assignment. Only a real role names who is waited on. */
    assigned: Boolean(raw),
    stage: workflow.stage || "",
  };
}

/* The case header renders Request evidence only when the action it actually
 * resolves is that one and this principal may take it. `next_action` wins over
 * `next_action_for_role` in nextActionView, so a role-only check can wrongly
 * suppress the panel's own control. Both screens guard on this one predicate. */
export function headerRequestControl(workflow = {}) {
  const raw = workflow.next_action || workflow.next_action_for_role || "";
  return raw === "REQUEST_EVIDENCE" && Boolean(workflow.actionable_by_me);
}

/* What is on the case is not the same as what was last uploaded.
 *
 * `readiness` alone is not an intake hold: a case is also HELD when the
 * reconciliation has blocking findings. Only the disclosure reason is a hold on
 * disclosure intake, so only that reason is reported as one here. */
export const DISCLOSURE_HOLD_REASON = "REQUIRED_DISCLOSURE_UNRESOLVED";

export function disclosureGate(loan = {}) {
  const workflow = loan.workflow || {};
  const attempt = workflow.disclosure_state || null;
  const record = workflow.disclosure_of_record_state !== undefined
    ? workflow.disclosure_of_record_state
    : loan.snapshot?.disclosures?.cd ? "APPLIED" : null;
  const held = loan.readiness === "HELD" && String(loan.readiness_reason || "") === DISCLOSURE_HOLD_REASON;
  return { attempt, record, held, refused: Boolean(attempt && !["APPLIED", "PARSED"].includes(attempt)) };
}

export function noCheckReason(loan = {}) {
  if (loan.readiness === "COMPARISON_ONLY") return "This case has no current check: it only compares documents, so there is no review to download.";
  const why = loan.readiness === "HELD" && loan.readiness_reason === DISCLOSURE_HOLD_REASON
    ? ["The latest Closing Disclosure upload has not been accepted, so the case is held.", ...(loan.workflow?.disclosure_reasons || [])].join(" ")
      + " The Documents tab shows what to send."
    : `No check has been run on version ${loan.version}. Run the check, then download the review.`;
  return `This case has no current check. ${why}`;
}

export function journeySteps(loan = {}, evaluation = null, proposals = []) {
  const docs = loan.snapshot?.disclosures || {};
  const gate = disclosureGate(loan);
  const disclosureHold = gate.held;
  const hasEstimate = Boolean(docs.le);
  const hasDisclosure = Boolean(docs.cd) || gate.record === "APPLIED";
  const hasEvaluation = Boolean(evaluation?.evaluation_id || loan.latest_evaluation_id);
  const pending = proposals.filter((proposal) => String(proposal.status || "").startsWith("PENDING"));
  const ready = loan.readiness === "READY_FOR_EXTERNAL_REVIEW";
  const steps = [
    { id: "baseline", label: "Baseline", detail: hasEstimate ? "Loan Estimate recorded" : "Terms and estimate" },
    { id: "disclosure", label: "Disclosure", detail: hasDisclosure ? (disclosureHold ? "Disclosure unresolved" : gate.refused ? "Closing Disclosure on record · last upload refused" : "Closing Disclosure on record") : "Lender disclosure" },
    { id: "reconcile", label: "Reconcile", detail: hasEvaluation ? "Server findings recorded" : "Tolerance comparison" },
    { id: "authority", label: "Authorize", detail: ready ? "External review confirmed" : pending.length ? "Independent decision pending" : "Correction or readiness" },
  ];
  let current = null;
  if (!hasEstimate) current = "baseline";
  else if (!hasDisclosure || disclosureHold) current = "disclosure";
  else if (!hasEvaluation) current = "reconcile";
  else if (!ready) current = "authority";
  const done = {
    baseline: hasEstimate,
    disclosure: hasDisclosure && !disclosureHold,
    reconcile: hasEvaluation,
    authority: ready,
  };
  return steps.map((step) => ({ ...step, state: done[step.id] ? "done" : step.id === current ? "current" : "ahead" }));
}

export function journeyMarkup(loan, evaluation, proposals = []) {
  const steps = journeySteps(loan, evaluation, proposals);
  const current = steps.find((step) => step.state === "current");
  return `<nav class="journey" aria-label="Case journey${current ? `; current step: ${current.label}` : ""}">
    <ol class="journey__list">
      ${steps.map((step, index) => `<li class="journey__step is-${step.state}">
        <span class="journey__n">${String(index + 1).padStart(2, "0")}</span>
        <span class="journey__body"><b>${step.label}</b><small>${step.detail}</small></span>
        <span class="journey__mark" aria-hidden="true">${step.state === "done" ? "✓" : step.state === "current" ? "•" : ""}</span>
      </li>`).join("")}
    </ol>
  </nav>`;
}

/* `workflow`, when given, refines the published stage with server facts: exception review with an
 * open counterparty request reads as waiting on that evidence. */
export function stageCopy(stage, workflow = null) {
  if (stage === "EXCEPTION_REVIEW" && workflow?.awaiting?.length) return "Exception review · evidence requested";
  return {
    DISCLOSURE_PROCESSING_OR_REVIEW: "Disclosure intake",
    LOAN_ESTIMATE_REQUIRED: "Loan Estimate required",
    CLOSING_DISCLOSURE_REQUIRED: "Closing Disclosure required",
    RECONCILIATION_REQUIRED: "Reconciliation required",
    EXCEPTION_REVIEW: "Exception review",
    REVIEW_READY: "Ready for independent confirmation",
    INDEPENDENT_APPROVAL: "Independent approval",
    EXTERNAL_REVIEW_READY: "External review ready",
  }[stage] || String(stage || "").replace(/_/g, " ").toLowerCase();
}
