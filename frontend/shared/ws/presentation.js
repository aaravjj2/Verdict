/* Shared presentation vocabulary for tasks and receipts.
 *
 * The server remains the source of the values. These helpers only decide how a
 * task name and a submission receipt read in the interface, so investigation,
 * tasks and activity cannot drift into three different vocabularies. */
import { badge, dateTime, esc, plainMoney, titleCase, toneFor } from "./core.js";
import { TASK_KINDS, taskLabel } from "../../lib/contracts.js";

export function caseAmounts(loan) {
  if (loan.readiness === "COMPARISON_ONLY") return '<span class="quiet">Not calculated</span>';
  const row = (label, amount, alert = false) => amount == null ? "" :
    `<span><span>${label}</span><b class="num${alert ? " num--bad" : ""}">${esc(plainMoney(amount))}</b></span>`;
  const due = loan.cure_shortfall_minor;
  const under = loan.finance_charge_understatement_minor;
  if (due == null && under == null) return '<span class="quiet">Awaiting review</span>';
  return `<div class="case-amounts">
    ${row("Shortfall", due, due > 0)}
    ${under > 0 ? row("Finance charge understated", under, true) : ""}
    ${row("Cure required", loan.required_cure_minor)}
    ${row("Credit recorded", loan.cure_credit_minor)}
  </div>`;
}

export function actorName(ref, names = {}) {
  const id = String(ref || "").replace(/^principal:/, "");
  if (id === "system-worker") return "Verdict processing service";
  if (id.startsWith("agent:")) return "Automated review";
  return Object.hasOwn(names, id) ? names[id] : id ? "Account on record" : "Not recorded";
}

export function requestLabel(task) {
  const base = TASK_KINDS[task.kind]?.label || "Evidence";
  const suffix = task.access_revoked ? "access revoked" : {
    REJECTED: "rejected", EXPIRED: "request expired", VALIDATED: "recorded", CANCELLED: "request cancelled",
  }[task.state] || "requested";
  return `${base} ${suffix}`;
}

export function taskName(task) {
  return !task.access_revoked && ["INVITED", "CREATED"].includes(task.state) ? taskLabel(task.kind) : requestLabel(task);
}

export function receiptReason(reason) {
  if (reason === "bound binder requires effective_date") return "A bound policy requires the date coverage starts.";
  if (reason === "bound binder requires coverage_amount_minor") return "A bound policy requires a coverage amount greater than zero.";
  if (reason === "effective_date must be YYYY-MM-DD") return "Enter a valid policy start date.";
  return String(reason).replace(/\b(coverage_amount_minor|annual_premium_minor|binder_status|effective_date|open_exception|fee_key|amount_minor)\b/g,
    field => fieldLabel(field).toLowerCase());
}

export function requestPhrase(task) {
  if (task.kind === "INSURANCE_BINDER") return "insurance-binder evidence";
  return `a ${(TASK_KINDS[task.kind]?.label || "evidence").toLowerCase()}`;
}

/* One vocabulary for workflow actions. The summary, inspector and ledger all
 * name the same server action the same way. */
export const ACTION_LABEL = {
  UPLOAD_ARTIFACT: "Upload the disclosure",
  UPLOAD_CLOSING_DISCLOSURE: "Upload the disclosure",
  UPLOAD_ARTIFACT_RECOVERY: "Upload the accepted disclosure again",
  RUN_EVALUATION: "Run reconciliation",
  PROPOSE_CORRECTION: "Prepare correction",
  REQUEST_EVIDENCE: "Request evidence",
  PROPOSE_READY_FOR_EXTERNAL_REVIEW: "Propose ready for review",
  DECIDE_PROPOSAL: "Open approvals",
  SUBMIT_EVIDENCE: "Counterparty submits evidence",
};

export function actionLabel(raw, fallback = "Review the current record") {
  return ACTION_LABEL[raw] || fallback;
}

/* Recorded event names in everyday words. An unknown name still shows, tidied. */
const EVENT_TITLE = {
  "loan.created": "Case opened",
  "loan.draft_updated": "Draft terms updated",
  "artifact.quarantined": "Document received",
  "document.received": "Document received",
  "artifact.applied": "Document applied",
  "artifact.evidence_only": "Evidence recorded",
  "artifact.rejected": "Document refused",
  "artifact.requeued": "Document sent for reading again",
  "artifact.set_aside": "Upload set aside",
  "artifact.intake_failed": "Document could not be read",
  "artifact.field_confirmed": "Document field confirmed",
  "evidence.received": "Evidence received",
  "evidence.requeued": "Evidence sent for reading again",
  "evidence.claim_reviewed": "Investigation note reviewed",
  "evaluation.completed": "Checks run",
  "finding.created": "Problem found",
  "readiness.changed": "Case status changed",
  "task.created": "Evidence request created",
  "task.invited": "Evidence requested",
  "task.access_invited": "Request code issued",
  "task.access_revoked": "Request access ended",
  "task.submitted": "Evidence submitted",
  "task.validated": "Evidence accepted",
  "task.rejected": "Evidence refused",
  "task.expired": "Evidence request expired",
  "proposal.created": "Proposal sent for approval",
  "proposal.stale": "Proposal out of date",
  "proposal.expired": "Proposal expired",
  "decision.recorded": "Decision recorded",
  "commit.applied": "Approved change applied",
  "question.created": "Lender question saved",
  "question.status_changed": "Lender question updated",
  "explanation.assessed": "Lender response assessed",
  "discrepancy.linked": "Difference linked to a question",
  "agent.run.authorized": "Investigation authorized",
  "agent.run.completed": "Investigation completed",
  "agent.run.failed": "Investigation failed",
};

export const eventTitle = (type) => EVENT_TITLE[type] || titleCase(String(type || "Event").replace(/[._]/g, " "));

export const fieldLabel = (key) => key
  .replace(/_minor$/, "")
  .replace(/_/g, " ")
  .replace(/\b\w/g, (letter) => letter.toUpperCase());

/* One receipt renderer for the peer page and the investigation request panel.
 * The receipt is always a server projection; `receipt_source` is shown when the
 * server supplies it and the local route is still labelled as server-read. */
export function receiptMarkup(input, { empty = "No submission has been received.", detail = true } = {}) {
  const submissions = Array.isArray(input) ? input : input?.submissions || [];
  if (!submissions.length) return `<p class="fine">${esc(empty)}</p>`;
  return submissions.map((submission) => {
    const received = submission.received_at || submission.created_at;
    const applied = submission.applied_to_version ?? submission.applied_version;
    const source = submission.receipt_source === "SERVER_RECORD"
      ? "Read from the server receipt record"
      : "Server-recorded submission";
    return `<div class="receipt receipt--server">
      <div class="receipt__head">
        <span>${badge(titleCase(submission.state || ""), toneFor(submission.state))}</span>
        <span class="fine">${received ? esc(dateTime(received)) : "Server timestamp unavailable"}${applied != null ? ` · applied to v${esc(applied)}` : ""}</span>
      </div>
      <p class="receipt__source">${esc(source)}</p>
      <dl class="receipt__fields">${Object.entries(submission.fields || {}).map(([key, value]) => `<div>
        <dt>${esc(fieldLabel(key))}</dt>
        <dd${key.endsWith("_minor") ? ' class="num"' : ""}>${esc(key.endsWith("_minor") ? plainMoney(value) : String(value))}</dd>
      </div>`).join("")}</dl>
      ${(submission.reasons || []).length ? `<ul class="receipt__reasons">${submission.reasons.map((reason) => `<li>${esc(receiptReason(reason))}</li>`).join("")}</ul>` : ""}
      <p class="fine mono">Receipt ${esc(submission.submission_id || "")}</p>
      ${detail ? `<details class="tech"><summary>Full submission receipt</summary><pre>${esc(JSON.stringify(submission, null, 2))}</pre></details>` : ""}
    </div>`;
  }).join("");
}

/* One renderer for a server change list ({ path, before, after }): the correction preview, a
 * proposal's recorded preview and the guide all print the same rows. Values are the server's own;
 * an APR keeps its four-decimal server string and nothing is recomputed or differenced here. */
const CHANGE_LABEL = {
  cure_credit_minor: "Recorded tolerance cure credit",
  "disclosures.cd.disclosed.apr_pct": "Disclosed APR",
  "disclosures.cd.disclosed.finance_charge_minor": "Disclosed finance charge",
  "disclosures.cd.disclosed.amount_financed_minor": "Amount financed",
};

export function changeLabel(path = "") {
  // Without its name, a changed fee read only "Amount" on the approver's screen.
  const fee = /^disclosures\.cd\.fees\.(.+)\.amount_minor$/.exec(path);
  return CHANGE_LABEL[path] || (fee ? titleCase(fee[1]) : fieldLabel(String(path).split(".").pop() || "value"));
}

/* A committed value on the case, read from the server snapshot by the change's own path. Fees are a list, named by key. */
export const snapshotValue = (loan, path) => String(path || "").split(".").reduce(
  (node, key) => (Array.isArray(node) ? node.find((item) => item.fee_key === key) : node?.[key]), loan?.snapshot);

export function changeValue(path = "", value) {
  if (value == null || value === "") return "—";
  if (/_minor$/.test(path)) return plainMoney(value);
  if (/_pct$/.test(path)) return `${value}%`;
  return String(value);
}

export function changesTable(changes = [], { caption = "", before = "Current", after = "Proposed" } = {}) {
  if (!changes.length) return "";
  return `<table class="chg">
    ${caption ? `<caption>${esc(caption)}</caption>` : ""}
    <thead><tr><th scope="col">Value</th><th scope="col" class="num">${esc(before)}</th><th scope="col" class="num">${esc(after)}</th></tr></thead>
    <tbody>${changes.map((change) => `<tr>
      <th scope="row">${esc(changeLabel(change.path))}</th>
      <td class="num mono">${esc(changeValue(change.path, change.before))}</td>
      <td class="num mono chg__after">${esc(changeValue(change.path, change.after))}</td>
    </tr>`).join("")}</tbody>
  </table>`;
}
