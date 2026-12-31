/* Pure renders for the investigation record: documents, counterparty requests,
 * corrections and audit history. The screen owns state and event wiring; these
 * tabs receive their data and the already-derived workflow actions. */
import {
  api, badge, busy, can, comp, dateTime, errorNotice, esc, findingHeadline, isStale, me, notice,
  plainMoney, percent, plural, proposalChanges, readinessLabel, sheet, shortDate,
  titleCase, toast, toneFor, wireRetry,
} from "../core.js";
import { DECISION_REASON_CODES, taskFields } from "../../../lib/contracts.js";
import { actionLabel, actorName, changesTable, eventTitle, receiptMarkup, receiptReason, taskName } from "../presentation.js";
import { disclosureGate, headerRequestControl } from "../guidance.js";
import { revisionComparison } from "./revision-comparison.js";
import { disclosureStudio } from "./disclosure-studio.js";
import { ruleTitle } from "./investigation-exam.js";

/* The screen owns routing; a record action that changes the case asks it to
 * re-read rather than maintaining a second copy of the case here. */
let caseReload = null;
export function setCaseReload(fn) { caseReload = fn; }
const reloadCase = (tab) => caseReload?.(tab);

function documentPanel(doc, kind, loan) {
  if (!doc) {
    return `<section class="doc doc--missing">
      <p class="doc__kind">${esc(kind)}</p>
      <h2>${esc(kind)} is not on this case</h2>
      <p class="quiet">${kind === "Closing Disclosure" ? "Reconciliation cannot produce fee findings until the lender's disclosure is uploaded and processed." : "The Loan Estimate is the baseline; without it, tolerance checks cannot run."}</p>
    </section>`;
  }
  const disclosed = doc.disclosed || {};
  return `<section class="doc">
    <header class="doc__head">
      <p class="doc__kind">${esc(kind)}</p>
      <p class="fine">Revision ${esc(doc.revision)} · issued ${esc(shortDate(doc.issued_on))}</p>
    </header>
    <dl class="doc__terms">
      <div><dt>APR</dt><dd class="num">${esc(percent(disclosed.apr_pct))}</dd></div>
      <div><dt>Finance charge</dt><dd class="num">${esc(plainMoney(disclosed.finance_charge_minor))}</dd></div>
      <div><dt>Amount financed</dt><dd class="num">${esc(plainMoney(disclosed.amount_financed_minor))}</dd></div>
    </dl>
    <div class="doc__provenance">
      <span>Source artifact <b>${esc(doc.source_artifact_id || "recorded in snapshot")}</b></span>
      <span>Case snapshot <b>${esc(String(loan.snapshot_hash || "—").slice(0, 20))}…</b></span>
      <span>Revision <b>${esc(doc.revision ?? "—")}</b></span>
    </div>
    <table class="dt dt--doc">
      <caption class="sr-only">${esc(kind)} fees</caption>
      <thead><tr><th>Section</th><th>Fee</th><th>Tolerance</th><th class="num">Amount</th></tr></thead>
      <tbody>${(doc.fees || []).map((fee) => `<tr>
        <td data-label="Section" class="mono">${esc(fee.section)}</td>
        <td data-label="Fee">${esc(fee.label)}</td>
        <td data-label="Tolerance">${esc(String(fee.tolerance_category || "").replace(/_/g, " ").toLowerCase())}</td>
        <td data-label="Amount" class="num">${esc(plainMoney(fee.amount_minor))}</td></tr>`).join("")}</tbody>
    </table>
  </section>`;
}

function comparisonDocuments(artifacts) {
  if (!artifacts.length) return `<p class="quiet">No document has been uploaded to this case yet.</p>`;
  return `<table class="dt">
    <caption class="sr-only">Documents on this comparison case</caption>
    <thead><tr><th>Received</th><th>Document</th><th>Status</th><th><span class="sr-only">Source</span></th></tr></thead>
    <tbody>${artifacts.map((artifact) => `<tr>
      <td data-label="Received">${esc(dateTime(artifact.received_at))}</td>
      <td data-label="Document">${esc(titleCase(artifact.kind.replace(/_/g, " ")))}<span class="fine">${esc(String(artifact.source || "").replace(/^upload:/, ""))}</span></td>
      <td data-label="Status">${artifact.state === "EVIDENCE_ONLY" ? "Read for comparison" : `${intakeBadge(artifact.state)}${artifact.reason ? `<span class="fine">${esc(artifact.reason)}</span>` : ""}`}</td>
      <td data-label="Source"><button class="btn btn--quiet" type="button" data-inspect-artifact="${esc(artifact.artifact_id)}">Inspect source</button></td>
    </tr>`).join("")}</tbody>
  </table>`;
}

export function documents(data) {
  if (data.loan.readiness === "COMPARISON_ONLY") return comparisonDocuments(data.artifacts || []);
  const docs = data.loan.snapshot?.disclosures || {};
  const next = data.loan.workflow;
  const mayEnterEstimate = next?.next_action === "ENTER_LOAN_ESTIMATE" && next.actionable_by_me;
  const canUpload = Boolean(docs.le) && can("artifact.upload") && !next?.peer;
  return `<div class="docs${comp === "ledger" ? " docs--l" : ""}">
    ${intakePanel(data)}
    ${disclosureStudio(data)}
    ${unresolvedEvidence(data)}
    ${mayEnterEstimate ? `<p><a class="btn btn--primary" href="#/loans/${esc(data.loan.loan_id)}/estimate">Enter Loan Estimate</a></p>` : ""}
    <div class="docs__pair">
      ${documentPanel(docs.le, "Loan Estimate", data.loan)}
      ${documentPanel(docs.cd, "Closing Disclosure", data.loan)}
    </div>
    ${canUpload ? `<section class="upload">
      <div class="upload__copy">
        <p class="kicker">Document intake</p>
        <h2>${docs.cd ? "Add a revised Closing Disclosure" : "Add the Closing Disclosure"}</h2>
        <p>Supported: the synthetic JSON disclosure, or a PDF the server can process. The server's intake worker reads the file;
          nothing is reconciled until it reports processing finished.</p>
        <p class="fine">The current disclosure revision is ${esc(docs.cd?.revision ?? "none")}. A new upload creates a new version; existing evidence is not overwritten in this interface.</p>
      </div>
      <form class="upload__form" data-upload-form>
        <label class="field"><span>Disclosure file</span>
          <input type="file" name="file" accept="application/json,application/pdf,.json,.pdf" aria-describedby="upload-hint"></label>
        <p class="hint" id="upload-hint">JSON is parsed immediately. PDF processing can take longer; this page waits for server state, not a timer.</p>
        <div class="upload__buttons">
          <button class="btn" type="button" data-sample>Use the sample disclosure</button>
          <button class="btn btn--primary" type="submit" disabled data-upload-submit>Upload and process</button>
        </div>
        <div id="upload-status" role="status" aria-live="polite"></div>
      </form>
    </section>` : ""}
  </div>`;
}

/* ── disclosure authority ───────────────────────────────────────────────── */

const INTAKE = {
  APPLIED: ["Applied", "ok", "This upload governs the loan and changed its version."],
  EVIDENCE_ONLY: ["Evidence only", "warn", "Recorded on the case, but it did not govern the loan."],
  REJECTED: ["Refused", "bad", "The server refused this upload."],
  QUARANTINED: ["Processing", "info", "Accepted and waiting on the server's intake worker."],
  PENDING: ["Queued", "info", "Accepted and not processed yet."],
  FAILED: ["Failed", "bad", "Intake did not complete for this file."],
};

const intakeLabel = (state) => INTAKE[String(state || "").toUpperCase()] || [titleCase(String(state || "received")), "mute", "Reported by the server."];
const intakeBadge = (state) => {
  const [label, tone] = intakeLabel(state);
  return badge(label, tone);
};

/* A dead intake job leaves the upload quarantined with a reason; it is no longer waiting on anyone's worker. */
export const shownState = (artifact) => artifact.state === "QUARANTINED" && artifact.reason ? "FAILED" : artifact.state;

/* What was uploaded is not the same as what is on the record. Three server
 * reads stay distinct here: the newest attempt, the document that governs, and
 * whether the case is actually held. */
function intakePanel(data) {
  const workflow = data.loan.workflow || {};
  const gate = disclosureGate(data.loan);
  const artifacts = data.artifacts || [];
  const reasons = workflow.disclosure_reasons || [];
  const held = gate.held;
  const disclosures = artifacts.filter((a) => a.kind === "closing_disclosure")
    .sort((a, b) => String(b.received_at).localeCompare(String(a.received_at)));
  const failed = (artifact) => Boolean(artifact) && shownState(artifact) === "FAILED";
  const attempt = failed(disclosures[0]) ? "FAILED" : gate.attempt || null;
  const record = failed(disclosures.find((a) => a.state !== "REJECTED")) ? "FAILED" : gate.record || null;
  const newest = [...artifacts].sort((a, b) => String(b.received_at).localeCompare(String(a.received_at)))[0]?.artifact_id;

  // The way back from a hold: the file that governs the current version, sent again unchanged.
  const source = data.loan.snapshot?.disclosures?.cd?.source_artifact_id;
  const accepted = held && (record === "EVIDENCE_ONLY" || record === "FAILED") && artifacts.find((artifact) => artifact.artifact_id === source);

  let line;
  if (held && !record) {
    line = "No accepted document governs this case. The attempts below are the server's own record of why the case is held.";
  } else if (held && record) {
    line = `The case is held while the document of record (${readinessSafe(record)}) is unresolved. A newer upload has not replaced it.`;
  } else if (gate.refused && record === "APPLIED") {
    line = "The latest upload was refused. The closing disclosure already on record remains in force, so the refusal does not hold the case.";
  } else if (record === "APPLIED") {
    line = "The closing disclosure on record is applied. The case is not held on intake.";
  } else if (!artifacts.length) {
    line = "No disclosure upload has been received for this case yet.";
  } else {
    line = "The server has not applied a disclosure of record for this case.";
  }

  return `<section class="intake" aria-label="Disclosure authority">
    <header class="intake__head">
      <div><p class="kicker">Disclosure authority</p>
        <h2>${esc(held ? "Held on intake" : gate.refused ? "Latest attempt refused" : "The document of record")}</h2></div>
      <dl class="intake__states">
        <div><dt>Case</dt><dd>${esc(readinessLabel(data.loan.readiness))}</dd></div>
        <div><dt>Latest attempt</dt><dd>${attempt ? intakeBadge(attempt) : `<span class="fine">none</span>`}</dd></div>
        <div><dt>Document of record</dt><dd>${record ? intakeBadge(record) : `<span class="fine">none</span>`}</dd></div>
      </dl>
    </header>
    <p class="intake__line">${esc(line)}</p>
    ${accepted ? `<p class="intake__line">To go back to the accepted Closing Disclosure, send the accepted file again (${esc(String(accepted.source || "").replace(/^upload:/, ""))}, unchanged). The newer upload is set aside and the case can be checked again. To replace it instead, upload a corrected file Verdict can read.</p>` : ""}
    ${reasons.length ? `<ul class="intake__reasons">${reasons.map((reason) => `<li>${esc(reason)}</li>`).join("")}</ul>` : ""}
    ${artifacts.length ? `<div class="intake__register">
      <table class="dt dt--intake">
        <caption class="sr-only">Disclosure uploads and their server-reported intake state</caption>
        <thead><tr><th>Received</th><th>File</th><th>Role on this case</th><th>Intake state</th><th class="num">Applied to</th><th>Server reason</th></tr></thead>
        <tbody>${artifacts.map((artifact) => { const role = artifactRole(artifact, data, newest); return `<tr class="art art--${esc(role.code)}" data-artifact-row="${esc(artifact.artifact_id)}" id="art-${esc(artifact.artifact_id)}">
          <td data-label="Received">${esc(dateTime(artifact.received_at))}</td>
          <td data-label="File"><span class="mono">${esc(artifact.artifact_id)}</span><span class="fine">${esc(String(artifact.source || "").replace(/^upload:/, ""))} · ${esc(artifact.field_count ?? 0)} fields · sha256 ${esc(String(artifact.sha256 || "").slice(0, 12))}…</span><button class="btn btn--quiet" type="button" data-inspect-artifact="${esc(artifact.artifact_id)}">Inspect source</button></td>
          <td data-label="Role on this case"><span class="art-role art-role--${esc(role.code)}">${esc(role.label)}</span>${role.latest ? `<span class="art-role art-role--latest">Latest attempt</span>` : ""}<span class="fine">${esc(role.note)}</span></td>
          <td data-label="Intake state">${intakeBadge(shownState(artifact))}</td>
          <td data-label="Applied to" class="num">${artifact.applied_to_version != null ? `v${esc(artifact.applied_to_version)}` : "—"}</td>
          <td data-label="Server reason"><span class="fine">${esc(artifact.reason || intakeLabel(shownState(artifact))[2])}</span></td>
        </tr>`; }).join("")}</tbody>
      </table>
    </div>` : ""}
    <p class="fine">The newest upload is not always the document that governs. Only a document the server did not refuse may govern the loan; only an applied one may be superseded.</p>
  </section>`;
}

const readinessSafe = (value) => titleCase(String(value || "").replace(/_/g, " "));

/* What each upload is to the case, from server facts only: the disclosure's recorded source
 * artifact is the document of record; another applied upload has been superseded; a refused or
 * failed upload never governed; a queued one is unresolved. */
function artifactRole(artifact, data, newest) {
  const source = data.loan.snapshot?.disclosures?.cd?.source_artifact_id;
  const state = String(shownState(artifact) || "").toUpperCase();
  const latest = artifact.artifact_id === newest && artifact.artifact_id !== source;
  if (artifact.artifact_id === source) {
    const applied = artifact.applied_to_version;
    const note = applied != null && applied !== data.loan.version
      ? `Created v${applied} · currently governs v${data.loan.version}`
      : `Created and governs v${data.loan.version}`;
    return { code: "record", label: "Document of record", note, latest };
  }
  if (state === "APPLIED") return { code: "superseded", label: "Superseded", note: `Created v${artifact.applied_to_version ?? "—"} · superseded by a later disclosure`, latest };
  if (state === "REJECTED" || state === "FAILED") return { code: "refused", label: "Refused", note: "Never governed the loan", latest };
  if (state === "EVIDENCE_ONLY") return { code: "evidence", label: "Evidence only", note: "Kept on the case; did not change figures", latest };
  return { code: "unresolved", label: "Unresolved", note: "Waiting on the server's intake worker", latest };
}

/* Evidence the case still lacks, from the server's own reads: information the workflow reports as
 * missing, checks it cannot decide, and counterparty requests not yet answered. */
function unresolvedEvidence(data) {
  const workflow = data.loan.workflow || {};
  const MISSING = { "disclosures.cd": "Closing Disclosure", "disclosures.le": "Loan Estimate", evaluation: "A reconciliation of the current version" };
  const items = [];
  for (const key of workflow.missing_information || []) items.push([MISSING[key] || titleCase(String(key).replace(/[._]/g, " ")), "Missing", "Reported missing by the server's workflow."]);
  for (const finding of data.findings || []) {
    if (finding.status !== "UNKNOWN") continue;
    const matching = (data.tasks || []).filter((item) => item.finding_id === finding.finding_id || (item.kind === "INSURANCE_BINDER" && finding.rule_id === "HAZARD_INSURANCE"));
    const task = matching.reduce((newest, item) => !newest || String(item.created_at) > String(newest.created_at) ? item : newest, null);
    items.push([finding.rule_id === "HAZARD_INSURANCE" ? "Hazard-insurance binder" : titleCase(finding.rule_id.replace(/_/g, " ")),
      task?.state === "REJECTED" ? "Rejected · request again" : task?.state === "EXPIRED" && !(task.submissions || []).length ? "Expired · request again" : task ? (task.submissions || []).length ? "Received · re-run reconciliation" : "Requested" : "Not requested",
      task ? `${taskName(task)} · ${titleCase(task.state)} · expires ${shortDate(task.expires_at)}` : `${finding.blocking ? "Blocking" : "Open"}: the server cannot decide this check without it.`]);
  }
  const OPEN_TASK_STATES = new Set(["CREATED", "INVITED"]);
  for (const task of data.tasks || []) {
    if (!OPEN_TASK_STATES.has(task.state) || (task.submissions || []).length || items.some((item) => item[2].startsWith(taskName(task)))) continue;
    items.push([taskName(task), "Requested", `Waiting on ${task.assignee_name || "the counterparty"} · expires ${shortDate(task.expires_at)}`]);
  }
  return `<section class="unres" aria-label="Evidence still required">
    <p class="panel__k">Evidence still required</p>
    ${items.length ? `<ul class="unres__list">${items.map(([what, state, note]) => `<li><b>${esc(what)}</b><span class="unres__state">${esc(state)}</span><span class="fine">${esc(note)}</span></li>`).join("")}</ul>`
      : `<p class="fine">The server reports no missing information and no undecided check on version v${esc(data.loan.version)}.</p>`}
  </section>`;
}

/* ── requests ───────────────────────────────────────────────────────────── */

function submissionReceipt(task) {
  const submissions = task.submissions || [];
  if (!submissions.length) return `<p class="fine">No submission has been received for this request.</p>`;
  return `${receiptMarkup(submissions, { empty: "No submission has been received for this request." })}
    <div class="receipt__actions">${submissions.map((submission) => `<button class="btn btn--quiet" type="button"
      data-receipt="${esc(submission.receipt_url || "")}" data-task="${esc(task.task_id)}"
      data-submission="${esc(submission.submission_id || "")}">Read receipt</button>`).join("")}</div>
    <p class="fine">Receipts are read from the server's own route, so any authorized session can reopen them.</p>`;
}

export function requests(data, actions) {
  const { loan, evaluation } = data;
  const applied = (task) => Math.max(0, ...(task.submissions || []).map((submission) => submission.applied_version || 0));
  const recorded = (data.audit || []).filter((event) => event.event_type === "evaluation.completed")
    .map((event) => event.details?.loan_version).filter(Number.isInteger);
  const evaluatedVersion = Math.max(0, evaluation?.loan_version ?? 0, ...recorded);
  const needsReassessment = (task) => applied(task) > evaluatedVersion
    && (evaluation != null || !loan.latest_evaluation_id && applied(task) === loan.version);
  const pending = data.tasks.filter(needsReassessment);
  const ordered = [...pending, ...data.tasks.filter((task) => !needsReassessment(task))];
  const headerHasRequest = headerRequestControl(loan.workflow);
  // The server takes a new request at any time, so an unanswered one can be sent again whatever is still open on the case.
  const replace = (task) => actions.ask
    ? `<p><button type="button" class="btn" data-action="request" data-reissue="${esc(task.task_id)}">Review replacement request</button></p>` : "";
  return `<section class="reqs">
    <header class="reqs__head">
      <div><p class="kicker">Counterparty evidence</p><h2>Evidence requests and reassessment</h2>
        <p>Track submissions, review their receipts, and return to the findings they support.</p></div>
      ${actions.request && !headerHasRequest ? `<button class="btn btn--primary" type="button" data-action="request">${esc(actionLabel("REQUEST_EVIDENCE"))}</button>` : ""}
    </header>
    ${pending.length ? `<div class="notice notice--warn">
      <p><strong>${esc(plural(pending.length, "request"))} with evidence awaiting reassessment</strong></p>
      <p class="fine">The accepted submissions are recorded on this case. Reconciliation evaluates their effect on the current revision.</p>
      ${actions.reconcile ? '<button class="btn" type="button" data-action="reconcile">Reconcile current revision</button>' : ""}
    </div><div id="requests-status" role="status"></div>` : ""}
    ${ordered.length ? ordered.map((task) => {
      const finding = data.findings.find((record) => record.finding_id === task.finding_id);
      const version = applied(task);
      const review = version <= evaluatedVersion ? `reconciliation recorded at v${evaluatedVersion}`
        : needsReassessment(task) ? "reassessment pending" : "reassessment status unavailable";
      const evaluationText = version > 0 ? `Evidence applied at v${version} · ${review}` : "";
      const replacement = data.tasks.find(other => other.kind === task.kind && other.requested_fee_key === task.requested_fee_key && ["INVITED", "VALIDATED"].includes(other.state) && other.created_at > task.created_at);
      return `<article class="req${task.access_revoked ? " req--revoked" : ""}">
      <div class="req__head">
        <div><h3>${esc(taskName(task))}</h3><p class="fine">Assigned to ${esc(task.assignee_name || (task.kind === "INSURANCE_BINDER" ? "the insurer" : "the title agent"))}</p></div>
        <div class="req__state">${task.access_revoked ? badge("Access revoked", "bad") : badge(titleCase(task.state), toneFor(task.state))}<span class="fine">${task.access_revoked ? `revoked ${esc(shortDate(task.access_revoked_at))}` : task.state === "EXPIRED" ? (new Date(task.expires_at) > new Date() ? "Closed: the case changed" : `Expired ${esc(shortDate(task.expires_at))}`) : ["INVITED", "CREATED"].includes(task.state) ? `Due ${esc(shortDate(task.expires_at))}` : "Closed"}</span></div>
      </div>
      ${task.access_revoked ? `<p class="req__revoked">This counterparty's access was ended. Every submission below is preserved on the case and remains readable here.</p>` : ""}
      ${task.state === "EXPIRED" && !replacement ? replace(task) : ""}
      ${task.state === "REJECTED" ? `<p>${replacement ? (replacement.state === "VALIDATED" ? "Historical rejection. Later evidence was accepted." : "Historical rejection. A newer request is open.") : "The sender needs a new invitation to correct this submission."} The original receipt stays on file.</p>
        ${!task.access_revoked && !replacement ? replace(task) : ""}` : ""}
      <details class="req__fields"><summary>Request details and review notes</summary>
        <p class="fine">Request ID <code>${esc(task.task_id)}</code> · Assignee ID <code>${esc(task.assignee_principal_id || "—")}</code></p>
        <p class="panel__k">Permitted fields</p>
        <p class="mono fine">${esc((task.permitted_fields || Object.keys(taskFields(task.kind))).join(" · "))}</p>
        ${finding ? `<p><a class="linkish" href="#/loans/${esc(loan.loan_id)}/examine/${esc(finding.finding_id)}">Open finding · ${esc(titleCase(finding.rule_id.replaceAll("_", " ")))}</a></p>`
          : task.finding_id ? `<p class="fine">Linked historical finding <code>${esc(task.finding_id)}</code></p>` : ""}
        ${task.instructions ? `<p class="fine">Request context · ${esc(receiptReason(task.instructions))}</p>` : ""}
        ${task.origin ? `<p class="fine">Originating claim · ${esc(titleCase(String(task.origin.claim_type || "").replaceAll("_", " ").toLowerCase()))} · ${esc(task.origin.claim_group)} ${esc(Number(task.origin.claim_index) + 1)} · report ${esc(String(task.origin.report_hash || "").slice(0, 16))}
          <button class="btn btn--quiet" type="button" data-open-origin-claim="${esc(task.task_id)}" data-origin-run="${esc(task.origin.run_id)}" data-origin-group="${esc(task.origin.claim_group)}" data-origin-index="${esc(task.origin.claim_index)}">Open the claim</button></p>` : ""}
        ${evaluationText ? `<p class="fine">${esc(evaluationText)}</p>` : ""}
      </details>
      ${submissionReceipt(task)}
      ${revokeControl(task, data.loan)}
    </article>`;
    }).join("")
      : `<div class="quiet quiet--box"><p>No evidence requested on this case.</p>
        <p class="fine">Use a request when a finding needs independent confirmation. It does not change the lender's figures; that needs a separate correction and approval.</p></div>`}
  </section>`;
}

/* ── correction ─────────────────────────────────────────────────────────── */

export function correction(data, actions) {
  const { loan, proposals, evaluation, tasks } = data;
  const ready = actions.ready;
  const canPrepare = actions.prepare;
  const pending = proposals.filter((proposal) => String(proposal.status).startsWith("PENDING"));
  const settled = loan.readiness === "READY_FOR_EXTERNAL_REVIEW";
  const blocking = data.findings.filter((finding) => finding.blocking);
  // A failed fee check stops blocking once the recorded credit covers it.
  const feeFailure = blocking.some((finding) => finding.status === "FAIL" && /^(TRID_|FINANCE_CHARGE|APR_|FEE_|PREPAID_|ESCROW_)/.test(finding.rule_id));
  // The server leaves an amount out when its check could not run: that is unknown, not zero.
  const checked = evaluation?.amounts?.trid_cure_shortfall_minor != null;
  const financeChecked = evaluation?.amounts?.finance_charge_understatement_minor != null;
  const shortfall = Number(evaluation?.amounts?.trid_cure_shortfall_minor || 0);
  const noCure = !pending.length && checked && shortfall === 0 && !feeFailure;
  const evidenceOnly = noCure && blocking.length > 0;
  const amounts = evaluation?.amounts || {};
  const apr = evaluation?.apr || {};
  const evidenceCount = (tasks || []).reduce((total, task) => total + (task.submissions || []).length, 0);
  return `<div class="corr">
    <section class="corr__main">
      <header class="corr__head">
        <div><p class="kicker">Correction &amp; authority</p><h2>${pending.length ? "A proposal is awaiting an independent decision" : settled ? "The file is ready for external review" : evidenceOnly ? "The figures are covered; the blocker is evidence" : noCure ? "No fee correction is needed on this version" : `${esc(actionLabel("PROPOSE_CORRECTION"))} against this version`}</h2>
          <p>${pending.length ? "The figures below are proposals, not applied values. A different account must decide." : settled ? "No further action is assigned. The record may move to external review; Verdict does not release funds." : evidenceOnly ? "The server's correction preview changes nothing: the recorded cure credit already equals the required cure. Request the missing evidence instead of proposing a no-op." : noCure ? "The recorded cure credit already equals the required cure. A readiness proposal is the next step; there is no fee operation to propose." : "The server computes the operations. You provide the reason; the approver sees both versions."}</p></div>
        ${(ready || canPrepare || actions.request) && !pending.length ? `<div class="corr__buttons">
          ${ready ? `<button class="btn" type="button" data-action="ready">${esc(actionLabel("PROPOSE_READY_FOR_EXTERNAL_REVIEW"))}</button>` : ""}
          ${actions.request && loan.workflow?.next_action_for_role !== "REQUEST_EVIDENCE" ? `<button class="btn" type="button" data-action="request">${esc(actionLabel("REQUEST_EVIDENCE"))}</button>` : ""}
          ${canPrepare && !noCure && loan.workflow?.next_action_for_role !== "PROPOSE_CORRECTION" ? `<button class="btn btn--primary" type="button" data-action="prepare">${esc(actionLabel("PROPOSE_CORRECTION"))}</button>` : ""}
        </div>` : pending.length ? `<p class="fine">A second proposal cannot be prepared against this version while an independent decision is pending.</p>` : ""}
      </header>
      <div data-scenario></div>
      <div class="corr__brief" aria-label="Current financial picture">
        <div><span>Required cure</span><strong class="num">${esc(plainMoney(amounts.trid_cure_minor))}</strong><small>Server calculation</small></div>
        <div><span>Credit recorded</span><strong class="num">${esc(plainMoney(loan.snapshot?.cure_credit_minor))}</strong><small>On version v${esc(loan.version)}</small></div>
        <div class="${checked ? (shortfall ? "is-bad" : "is-ok") : ""}"><span>Outstanding shortfall</span><strong class="num">${esc(checked ? plainMoney(shortfall) : "—")}</strong><small>${checked ? (shortfall ? "Still requires a remedy" : "Covered by the record") : "Not checked on this version"}</small></div>
        <div class="${amounts.finance_charge_understatement_minor ? "is-bad" : ""}"><span>Finance-charge understatement</span><strong class="num">${esc(financeChecked ? plainMoney(amounts.finance_charge_understatement_minor) : "—")}</strong><small>${financeChecked ? "Separate from the fee cure" : "Not checked on this version"}</small></div>
      </div>
      <p class="fine">APR disclosed / computed: ${esc(percent(apr.original_pct))} / ${esc(percent(apr.computed_pct))} · Δ ${esc(String(apr.delta_pp ?? "—"))} pp · ${esc(plural(evidenceCount, "counterparty submission"))} on the record. Only the server's current evaluation is used for the figures above.</p>
      <div id="corr-status" role="status" aria-live="polite"></div>
      ${canPrepare && !pending.length && !noCure ? `<section class="impact" data-corr-preview aria-live="polite">
        <p class="panel__k">Impact preview</p><p class="fine">Reading the server's correction preview…</p></section>` : ""}

      ${ready ? `<div class="corr__ready">
        <p class="panel__k">Readiness proposal</p>
        <p>All blocking findings are cleared on version ${esc(loan.version)}. A readiness proposal asks an approver to confirm the file may move to external review. It does not release funds.</p>
      </div>` : ""}

      ${proposals.length ? `<div class="props">
        ${proposals.map((proposal) => {
          const recorded = proposal.preview?.changes || [];
          const changes = recorded.length ? [] : proposalChanges(proposal, loan).filter((change) => String(change.before) !== String(change.after));
          const stale = isStale(proposal, loan);
          const decided = proposal.status === "APPROVED" ? "Approved" : proposal.status === "REJECTED" ? "Rejected — not applied" : "Proposed";
          return `<article class="prop${stale && String(proposal.status).startsWith("PENDING") ? " prop--stale" : ""}">
            <div class="prop__head">
              <div><h3>${esc(titleCase(proposal.action_type))}</h3>
                <p class="fine">Prepared on v${esc(proposal.expected_version)}</p></div>
              <div class="prop__state">${badge(titleCase(proposal.status), toneFor(proposal.status))}
                ${stale && String(proposal.status).startsWith("PENDING") ? badge("Stale", "bad") : ""}</div>
            </div>
            <p class="prop__reason">${esc(proposal.intent?.reason || proposal.reason || "No reason recorded.")}</p>
            ${recorded.length ? changesTable(recorded, { caption: `Server-recorded values · written against v${proposal.expected_version}`, before: "When proposed", after: decided })
              : changes.length ? `<table class="dt dt--mini"><thead><tr><th>Value</th><th class="num">Current</th><th class="num">Proposed</th></tr></thead>
              <tbody>${changes.map((change) => `<tr><td data-label="Value">${esc(change.label)}</td>
                <td data-label="Current" class="num">${esc(change.before)}</td>
                <td data-label="Proposed" class="num">${esc(change.after)}</td></tr>`).join("")}</tbody></table>` : `<p class="fine">No value changed in this proposal.</p>`}
            <div class="prop__foot">
              <span class="fine">${proposalPeople(proposal, data.actorNames)}</span>
              <button class="linkish" type="button" data-proposal="${esc(proposal.proposal_id)}">Inspect intent →</button>
            </div>
            <div class="prop__detail" hidden></div>
          </article>`;
        }).join("")}
      </div>` : `<div class="quiet quiet--box"><p>No correction has been proposed.</p>
        <p class="fine">${noCure ? (blocking.length ? "The cure credit already covers the required cure. The remaining blocker is evidence, not a fee change." : "The cure credit already covers the required cure. No fee correction is needed; readiness can be proposed instead.") : `Use “${esc(actionLabel("PROPOSE_CORRECTION"))}” when a finding needs a remedy. The proposal is written against the current version and must be approved by another identity.`}</p></div>`}
    </section>

    <aside class="corr__side">
      <section class="panel">
        <p class="panel__k">Why two people</p>
        <p>One identity prepares the correction; another authorizes it. The decision endpoint records the proposal's intent hash and expected version, so an out-of-date proposal cannot be approved.</p>
        <p class="fine">A rejected proposal stays in the record with its reason. The case is not silently changed.</p>
      </section>
      <section class="panel">
        <p class="panel__k">Current figures</p>
        <dl class="corr__figs">
          <div><dt>Version</dt><dd>v${esc(loan.version)}</dd></div>
          <div><dt>Required cure</dt><dd class="num">${esc(plainMoney(evaluation?.amounts?.trid_cure_minor))}</dd></div>
          <div><dt>Shortfall</dt><dd class="num">${esc(checked ? plainMoney(evaluation.amounts.trid_cure_shortfall_minor) : "—")}</dd></div>
          <div><dt>Cure credit</dt><dd class="num">${esc(plainMoney(loan.snapshot?.cure_credit_minor))}</dd></div>
        </dl>
      </section>
      ${assistPanel(data)}
    </aside>
  </div>`;
}

/* ── governed assistance ────────────────────────────────────────────────── */

/* The offline closing coordinator: fixed rules over the case's own server reads, no model. It may
 * read, explain and prepare one write at a time; every write waits for the person who started the
 * run, and the server refuses anything outside the run's capabilities. It cannot decide proposals,
 * change committed figures directly, release funds or produce evidence. */
const ASSIST_STATUS = {
  NEEDS_CONFIRMATION: ["Prepared · awaiting your confirmation", "warn"],
  WAITING_FOR_EVIDENCE: ["Waiting on evidence", "info"],
  WAITING_FOR_HUMAN: ["Waiting on a person", "info"],
  HANDED_OFF: ["Handed back to you", "mute"],
  COMPLETED: ["Finished", "ok"],
  CANCELLED: ["Cancelled", "mute"],
  FAILED: ["Stopped", "bad"],
  BLOCKED: ["Stopped by policy", "bad"],
  STALE: ["Case changed · run stopped", "mute"],
  AUTHORIZATION_ENDED: ["Run ended", "mute"],
  RESUME_LIMIT: ["Paused", "mute"],
  PROGRESS: ["Still reading the case", "info"],
};
const TOOL_COPY = {
  create_counterparty_task: "Send a scoped evidence request",
  create_correction_proposal: "Propose the correction for independent approval",
  calculate_closing_compliance: "Re-run the deterministic reconciliation",
};
const READINESS = "READY_FOR_EXTERNAL_REVIEW";
/* What each stopping rule means for the reader. The server's own sentence stays under "Rules applied". */
const STOP_COPY = {
  "DISCLOSURE.MISSING": "This case has no Closing Disclosure. Add the lender's on the Documents tab.",
  "DISCLOSURE.PROCESSING": "The newest Closing Disclosure is still being read.",
  "DISCLOSURE.UNRESOLVED": "The newest Closing Disclosure could not be applied. The Documents tab says why; add a corrected one there.",
  "EVIDENCE.NO_ASSIGNEE": "No standing counterparty can receive this request. Use Request evidence on the Evidence requests tab: it issues a single-use invitation scoped to this one request.",
  "TASK.ESCALATE": "This evidence was requested several times without settling the check. Contact the counterparty directly.",
  "EVALUATION.NOT_EVALUABLE": "Some checks could not be made because information is missing. Review the disclosure on the Documents tab first.",
  "CORRECTION.NO_OPS": "Checks still fail, but the rules have no change to suggest. A person must review the disclosure.",
  "CORRECTION.REJECTED_BEFORE": "An approver rejected this correction. Find out what they need before sending it again.",
  "CORRECTION.EXPIRED_REPEATEDLY": "This correction was sent more than once and nobody decided in time. Ask an approver to look at it.",
  "REVIEW.REJECTED_BEFORE": "An approver rejected the readiness proposal. Ask what is missing before sending it again.",
  "REVIEW.EXPIRED_REPEATEDLY": "Readiness was proposed more than once and nobody decided in time. Ask an approver to look at it.",
  "REVIEW.REACHED": "This case is ready for external review. Releasing funds and delivering the disclosure stay outside Verdict.",
};
/** One plain sentence on why the run is not moving; the server's own message where there is no better one. */
function stopText(view, data) {
  const last = (view.decisions || []).at(-1);
  const rule = view.waiting?.rule || last?.rule;
  if (view.status === "AUTHORIZATION_ENDED" || /^(STEP_BUDGET_EXHAUSTED|DEADLINE_EXCEEDED)/.test(view.message))
    return "This run can no longer act: its time or steps are used up, or its authorization ended. What it already sent or proposed still stands. A new run carries on from there.";
  if (last?.outcome === "DECLINED") return "The prepared step was declined, so nothing was written.";
  if (rule === "PROPOSAL.AWAIT_DECISION" && view.waiting) return (view.waiting.workflow === "external_review_readiness"
    ? "The proposal to mark this case ready for external review" : "The correction") + " is waiting for a separate approver. Nothing more is proposed until they decide.";
  if (rule === "TASK.AWAIT_SUBMISSION") {
    const task = (data.tasks || []).find((item) => view.waiting?.watch?.task_ids?.includes(item.task_id));
    if (task) return `${taskName(task)} from ${task.assignee_name || "the counterparty"}. They can answer until ${dateTime(task.expires_at)}.`;
  }
  return STOP_COPY[rule] || view.message;
}

/** The approver's earlier "no" to exactly this proposal, which a new run does not know about. */
function rejectedBefore(args, data) {
  const flat = (ops) => JSON.stringify((ops || []).map((op) => Object.entries(op).sort(([a], [b]) => (a < b ? -1 : 1))));
  const old = data.proposals.find((item) => item.status === "REJECTED" && item.action_type === args.action_type && flat(item.intent?.ops) === flat(args.ops));
  if (!old) return "";
  const reason = DECISION_REASON_CODES[old.status_reason];
  return `${actorName(old.decision?.actor_principal_id, data.actorNames)} already rejected this same proposal${reason ? ` (${reason.toLowerCase()})` : ""}. Confirm only if something has changed since.`;
}
const ASSIST_INFERENCE = { mode: "offline automation (deterministic rules, no model)", provider: "none", model: "none" };

function assistPanel(data) {
  const may = can("agent.run") && can("task.create");
  return `<section class="panel assist" data-assist aria-live="polite">
    <p class="panel__k">Assisted closing · deterministic rules</p>
    <p>Reads this case with Verdict's fixed closing rules and prepares the next step for you to confirm. No model is involved.</p>
    <ul class="assist__limits"><li>Cannot approve or reject a proposal</li><li>Cannot change a figure without an approved proposal</li><li>Cannot release funds or create evidence</li></ul>
    <div data-assist-body><p class="fine">Reading the latest run on this case…</p></div>
    ${may ? `<button class="btn" type="button" data-assist-start>Prepare next steps</button>` : `<p class="fine">Only the closing team may start a run. Its record is shown to every reader of the case.</p>`}
    <p class="fine">No live model is connected in this workspace, and none is called.</p>
  </section>`;
}

export function normalizeRun(raw, run = {}) {
  const state = raw.state && typeof raw.state === "object" ? raw.state : raw;
  return {
    run_id: raw.run_id || run.run_id,
    status: state.status === "COMPLETED" && /^Handed off/.test(state.message || "") ? "HANDED_OFF" : state.status || raw.status || run.state,
    message: state.message || raw.message || "",
    pending: state.pending ?? raw.pending ?? null,
    waiting: state.waiting ?? raw.waiting ?? null,
    decisions: raw.decisions || raw.items || [],
    steps: raw.steps_used ?? state.steps_used ?? run.steps_used,
    max: raw.max_steps ?? state.max_steps ?? run.max_steps ?? run.max,
    authorizer: run.authorized_by,
    created: run.created_at,
  };
}

/** What one Confirm or Decline did, read from the server's decision on that exact step. */
export function decisionToast(verb, digest, result) {
  const outcome = (result.decisions || []).find((step) => step.digest === digest)?.outcome;
  if (verb === "confirm" && outcome === "SUCCEEDED") return ["Step confirmed and written by the server", "ok"];
  if (verb === "decline" && outcome === "DECLINED") return ["Step declined", "warn"];
  if (outcome === "FAILED") return ["The server could not confirm the step. Check the run record.", "warn"];
  if (outcome === "DENIED" || outcome === "REFUSED") return ["The server refused the step. Nothing was changed.", "warn"];
  if (["FAILED", "CANCELLED", "BLOCKED", "AUTHORIZATION_ENDED"].includes(result.status)) return ["This run has ended. Nothing was changed by this click.", "warn"];
  return ["The case moved on. Nothing was changed by this click.", "warn"];
}

/* The pressed button is gone after a repaint, so the keyboard focus goes to where the run now stands. */
let focusStatus = false;
function focusRun(host) {
  const status = host.querySelector(".assist__status");
  if (!status || (document.activeElement && document.activeElement !== document.body)) return;
  status.tabIndex = -1;
  status.focus({ preventScroll: true });
}

function pendingMarkup(pending, data, mine) {
  const args = pending.arguments || {};
  const readiness = args.action_type === READINESS;
  const warnings = (pending.warnings || []).map((warning) => (typeof warning === "string" ? warning : warning.message || JSON.stringify(warning)))
    .filter((warning) => !warning.startsWith("Non-blocking review finding"));
  let detail = "";
  if (readiness) {
    const covered = data.findings.filter((finding) => finding.status === "FAIL" && !finding.blocking);
    detail = `<p>No check blocks this case any more. A separate approver decides whether it is ready. This does not release funds.</p>
      ${covered.length ? `<p class="fine">For the approver to see, covered by the recorded credit:</p><ul class="fine">${covered.map((finding) => `<li>${esc(findingHeadline(finding, data.loan))}</li>`).join("")}</ul>` : ""}`;
  } else if (pending.tool === "create_correction_proposal" && args.ops) {
    const changes = proposalChanges({ intent: { ops: args.ops } }, data.loan);
    detail = `<p>These are the changes Verdict's rules calculate for this case.</p>
      <table class="dt dt--mini"><thead><tr><th>Value</th><th class="num">Current</th><th class="num">Would propose</th></tr></thead>
      <tbody>${changes.map((change) => `<tr><td>${esc(change.label)}</td><td class="num">${esc(change.before)}</td><td class="num">${esc(change.after)}</td></tr>`).join("")}</tbody></table>
      <p class="fine">Confirming creates a proposal only. A different person must approve it before any figure changes.</p>`;
  } else if (pending.tool === "create_counterparty_task") {
    detail = `<dl class="corr__figs"><div><dt>Request</dt><dd>${esc(taskName({ kind: args.kind }))}</dd></div>
      <div><dt>To</dt><dd>${esc((data.tasks || []).find((task) => task.assignee_principal_id === args.assignee_principal_id)?.assignee_name || (args.kind === "INSURANCE_BINDER" ? "The insurer" : "The title agent"))}</dd></div></dl>
      <p class="fine">${esc(args.instructions || "")}</p>`;
  }
  const before = pending.tool === "create_correction_proposal" ? rejectedBefore(args, data) : "";
  if (before) warnings.unshift(before);
  return `<div class="assist__pending">
    <p class="assist__tool">${esc(readiness ? "Propose readiness for external review" : TOOL_COPY[pending.tool] || titleCase(String(pending.tool || "").replace(/_/g, " ")))}</p>
    ${warnings.length ? `<ul class="assist__warn">${warnings.map((warning) => `<li>${esc(warning)}</li>`).join("")}</ul>` : ""}
    ${detail || `<p>${esc(pending.rationale || "")}</p>`}
    <p class="fine mono">Rule ${esc(pending.rule || "—")} · written against v${esc(pending.loan_version ?? data.loan.version)} · digest ${esc(String(pending.digest || "").slice(0, 12))}</p>
    ${mine ? `<div class="assist__buttons"><button class="btn btn--primary" type="button" data-assist-confirm="${esc(pending.digest)}">Confirm this step</button>
      <button class="btn btn--quiet" type="button" data-assist-decline="${esc(pending.digest)}">Decline</button></div>`
      : `<p class="fine">Only the person who started this run may confirm it.</p>`}
  </div>`;
}

function runMarkup(view, data) {
  const [own, tone] = ASSIST_STATUS[view.status] || [titleCase(String(view.status || "Unknown")), "mute"];
  const mine = view.authorizer ? view.authorizer === me()?.principal_id : true;
  const label = mine ? own : own.replace("awaiting your confirmation", "awaiting confirmation").replace("Handed back to you", "Handed back to the closing team");
  const decisions = view.decisions || [];
  return `<div class="assist__run">
    <p class="assist__status">${badge(label, tone)}</p>
    ${view.status !== "NEEDS_CONFIRMATION" ? `<p class="assist__msg">${esc(stopText(view, data))}</p>` : ""}
    ${view.pending && view.status === "NEEDS_CONFIRMATION" ? pendingMarkup(view.pending, data, mine) : ""}
    ${decisions.length ? `<details class="calc-steps assist__trail"><summary>Rules applied <span>${esc(plural(decisions.length, "step"))}</span></summary>
      <ol>${decisions.map((step) => `<li><b class="mono">${esc(step.rule)}</b> · ${esc(titleCase(String(step.outcome || "").replace(/_/g, " ")))}<br><span class="fine">${esc(step.rationale || "")}</span></li>`).join("")}</ol></details>` : ""}
    <p class="fine mono">${esc(view.run_id || "")}${view.steps != null ? ` · ${esc(view.steps)}/${esc(view.max ?? "—")} steps` : ""}${view.created ? ` · started ${esc(dateTime(view.created))}` : ""}</p>
  </div>`;
}

export async function fillAssist(data) {
  const host = document.querySelector("[data-assist]");
  if (!host) return;
  const body = host.querySelector("[data-assist-body]");
  const paintRun = (view) => {
    if (!document.body.contains(host)) return;
    body.innerHTML = runMarkup(view, data);
    wireAssist(host, data, view);
    if (focusStatus) { focusStatus = false; focusRun(host); }
  };
  const load = async () => {
    try {
      const runs = ((await api.agentRuns(data.loan.loan_id)).items || [])
        .filter((run) => run.agent_kind === "closing_coordinator" && run.network_name === "offline_automation")
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      if (!runs.length) { body.innerHTML = `<p class="fine">No run has been started on this case.</p>`; return; }
      const latest = runs[0];
      const read = async () => normalizeRun(await api.automation(latest.run_id), latest);
      let shown = await read();
      paintRun(shown);
      // The case reloads the moment someone answers or decides; the run follows a little later. Look again a few times.
      for (const wait of [2000, 4000, 8000]) {
        if (!shown.waiting) break;
        await new Promise((done) => setTimeout(done, wait));
        if (!document.body.contains(host) || host.dataset.assistRun) break;
        const now = await read();
        if (now.status !== shown.status || now.message !== shown.message) paintRun(now);
        shown = now;
      }
    } catch (error) {
      if (can("agent.read") || can("agent.run")) {
        body.innerHTML = errorNotice(error, { retry: "Try again" });
        wireRetry(() => load());
      } else {
        body.innerHTML = `<p class="fine">Run records are not visible to this role.</p>`;
      }
    }
  };
  host.querySelector("[data-assist-start]")?.addEventListener("click", (event) => startAssist(event.currentTarget, data, paintRun, body));
  await load();
}

async function startAssist(button, data, paintRun, body) {
  button.closest("[data-assist]").dataset.assistRun = "new";
  await busy(button, async () => {
    body.innerHTML = `<p class="fine">Reading the case with the closing rules…</p>`;
    let run, meta;
    try {
      run = await api.createAgentRun({
        agent_kind: "closing_coordinator", loan_id: data.loan.loan_id, objective: "Advance this closing file to its next governed step",
        network_name: "offline_automation", inference: ASSIST_INFERENCE, max_steps: 60, max_duration_seconds: 3600,
        consent: { granted: true, statement: "I authorize the deterministic closing coordinator to read this case and prepare steps. Every write waits for my confirmation.", origins: [] },
      });
      // The run token is deliberately dropped: the cookie session is the authorizer's credential here.
      meta = { run_id: run.run_id, authorized_by: me()?.principal_id, created_at: run.created_at, max_steps: run.max_steps };
      await api.resumeAutomation(run.run_id, {});
    } catch (error) {
      body.innerHTML = errorNotice(error);
      return;
    }
    const readRun = async () => {
      try {
        paintRun(normalizeRun(await api.automation(run.run_id), meta));
      } catch (error) {
        body.innerHTML = errorNotice(error, { retry: "Try again" });
        wireRetry(() => readRun());
      }
    };
    await readRun();
  });
}

function wireAssist(host, data, view) {
  const body = host.querySelector("[data-assist-body]");
  const repaint = async () => {
    try {
      const now = normalizeRun(await api.automation(view.run_id), { ...view, authorized_by: view.authorizer, created_at: view.created });
      body.innerHTML = runMarkup(now, data);
      wireAssist(host, data, now);
      focusRun(host);
    } catch (error) {
      body.querySelector("[data-assist-read-error]")?.remove();
      body.insertAdjacentHTML("beforeend", `<div data-assist-read-error>${errorNotice(error, { retry: "Try again" })}</div>`);
      wireRetry(() => repaint());
    }
  };
  const decide = (verb) => async (event) => {
    const button = event.currentTarget;
    await busy(button, async () => {
      try {
        const digest = button.dataset[verb === "confirm" ? "assistConfirm" : "assistDecline"];
        const result = normalizeRun(await api.resumeAutomation(view.run_id, { [verb]: digest }), view);
        const wrote = (result.decisions || []).some((step) => step.kind === "write" && step.outcome === "SUCCEEDED");
        toast(...decisionToast(verb, digest, result));
        if (wrote) { focusStatus = true; await reloadCase("correction"); }
        else {
          await repaint();
        }
      } catch (error) {
        if (error.code === "RUN_AUTHORIZATION_ENDED") return repaint();
        body.insertAdjacentHTML("beforeend", errorNotice(error));
      }
    });
  };
  host.querySelector("[data-assist-confirm]")?.addEventListener("click", decide("confirm"));
  host.querySelector("[data-assist-decline]")?.addEventListener("click", decide("decline"));
}

function proposalPeople(proposal, names) {
  const author = actorName(proposal.intent?.proposed_by || proposal.created_by, names);
  const decision = proposal.decision;
  const expires = proposal.expires_at || proposal.intent?.expires_at;
  const detail = decision
    ? `${proposal.status === "APPROVED" ? "Approved" : "Rejected"} by ${actorName(decision.actor_principal_id, names)}`
    : proposal.status === "EXPIRED" && expires ? `Expired ${dateTime(expires)}`
    : proposal.status?.startsWith("PENDING") && expires ? `Expires ${dateTime(expires)}` : "";
  return esc(`Proposed by ${author}${detail ? " · " + detail : ""}`);
}

/* ── history ────────────────────────────────────────────────────────────── */

const CAUSE = {
  "loan.created": "Case opened with the Loan Estimate",
  "proposal.applied": "Approved correction applied",
};
function causeCopy(cause = "") {
  if (CAUSE[cause]) return CAUSE[cause];
  const [kind, ref] = String(cause).split(":");
  if (kind === "evidence.received") return `Document applied · ${ref || ""}`;
  if (kind === "proposal.applied") return `Approved correction applied · ${ref || ""}`;
  if (kind === "task.submission") return `Counterparty evidence recorded · ${ref || ""}`;
  return titleCase(String(cause).replace(/[._:]/g, " "));
}

/* Immutable versions: what caused each one and the snapshot it sealed. */
function versionsTable(data) {
  const versions = [...(data.loan.versions || [])].sort((a, b) => b.version - a.version);
  if (!versions.length) return "";
  return `<section class="versions"><p class="panel__k">Versions</p>
    <table class="dt dt--versions"><caption class="sr-only">Immutable versions of this case</caption>
      <thead><tr><th>Version</th><th>What changed it</th><th>By</th><th>Recorded</th><th>Snapshot</th></tr></thead>
      <tbody>${versions.map((version) => `<tr${version.version === data.loan.version ? ' class="is-current"' : ""}>
        <td data-label="Version" class="mono">v${esc(version.version)}${version.version === data.loan.version ? ` <span class="art-role art-role--record">current</span>` : ` <span class="fine">Historical</span>`}</td>
        <td data-label="What changed it">${esc(causeCopy(version.cause))}</td>
        <td data-label="By" class="mono fine">${esc(actorName(version.created_by, data.actorNames))}</td>
        <td data-label="Recorded">${esc(dateTime(version.created_at))}</td>
        <td data-label="Snapshot" class="mono fine">${esc(String(version.snapshot_hash || "").slice(0, 12))}…</td></tr>`).join("")}</tbody>
    </table></section>`;
}

/* Every reconciliation, newest first, with the server's headline figures beside the previous run.
 * The figures are each evaluation's own; nothing is subtracted in the browser. */
export async function fillEvaluations(data) {
  const host = document.querySelector("[data-evals]");
  if (!host) return;
  try {
    const list = (await api.evaluations(data.loan.loan_id)).items || [];
    const full = await Promise.all(list.slice(0, 6).map((item) => api.evaluation(item.evaluation_id)));
    const rows = full.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    if (!document.body.contains(host)) return;
    if (!rows.length) { host.innerHTML = `<p class="panel__k">Reconciliations</p><p class="fine">No reconciliation has been recorded on this case.</p>`; return; }
    const cell = (value, previous, render) => `<td class="num${previous !== undefined && String(previous) !== String(value) ? " is-diff" : ""}">${esc(render(value))}</td>`;
    const trail = (() => {
      if (rows.length < 2) return "";
      const bad = (finding) => finding && (finding.status === "FAIL" || finding.status === "UNKNOWN");
      const byRule = (evaluation) => new Map((evaluation.findings || []).map((finding) => [finding.rule_id, finding]));
      const latestFindings = byRule(rows[0]);
      const priorFindings = byRule(rows[1]);
      const rules = [...new Set([...latestFindings.keys(), ...priorFindings.keys()])];
      const resolved = rules.filter((rule) => bad(priorFindings.get(rule)) && latestFindings.get(rule)?.status === "PASS");
      const unverified = rules.filter((rule) => bad(priorFindings.get(rule)) && (!latestFindings.has(rule) || latestFindings.get(rule).status === "NOT_APPLICABLE"));
      const opened = rules.filter((rule) => !bad(priorFindings.get(rule)) && bad(latestFindings.get(rule)));
      const persisting = rules.filter((rule) => bad(priorFindings.get(rule)) && bad(latestFindings.get(rule)));
      const block = (title, list, empty) => `<section><h4>${esc(title)}</h4>${list.length ? `<ul>${list.map((rule) => `<li>${esc(titleCase(rule.replaceAll("_", " ")))}</li>`).join("")}</ul>` : `<p class="fine">${esc(empty)}</p>`}</section>`;
      return `<div class="ea__compare" aria-label="Finding changes since the previous reconciliation">
        <p class="panel__k">Findings since v${esc(rows[1].loan_version)}</p>
        <div class="ea__compare-grid">
          ${block("Resolved", resolved, "No check was cleared.")}
          ${block("Still open", persisting, "No check remains open.")}
          ${block("Newly failing", opened, "No new failure appeared.")}
          ${unverified.length ? block("No comparable result", unverified, "") : ""}
        </div></div>`;
    })();
    host.innerHTML = `<p class="panel__k">Reconciliations</p>
      <table class="dt dt--evals"><caption class="sr-only">Reconciliations recorded on this case</caption>
        <thead><tr><th>Evaluation</th><th>Result</th><th class="num">Required cure</th><th class="num">Shortfall</th><th class="num">Finance-charge gap</th><th class="num">Computed APR</th><th class="num">Blockers</th></tr></thead>
        <tbody>${rows.map((evaluation, index) => {
          const prior = rows[index + 1];
          const amounts = evaluation.amounts || {};
          const before = prior?.amounts || {};
          const failing = (evaluation.findings || []).filter((finding) => finding.blocking).length;
          const failingBefore = prior ? (prior.findings || []).filter((finding) => finding.blocking).length : undefined;
          return `<tr${evaluation.evaluation_id === data.evaluation?.evaluation_id ? ' class="is-current"' : ""}>
            <td data-label="Evaluation"><span class="mono">v${esc(evaluation.loan_version)}</span> <span class="fine">${esc(dateTime(evaluation.created_at))}</span>${evaluation.evaluation_id === data.evaluation?.evaluation_id ? ` <span class="art-role art-role--record">current</span>` : ` <span class="fine">Historical</span>`}</td>
            <td data-label="Result">${badge(titleCase(evaluation.status), toneFor(evaluation.status))}</td>
            ${cell(amounts.trid_cure_minor, prior ? before.trid_cure_minor : undefined, plainMoney)}
            ${cell(amounts.trid_cure_shortfall_minor, prior ? before.trid_cure_shortfall_minor : undefined, plainMoney)}
            ${cell(amounts.finance_charge_understatement_minor, prior ? before.finance_charge_understatement_minor : undefined, plainMoney)}
            ${cell(evaluation.apr?.computed_pct, prior ? prior.apr?.computed_pct : undefined, percent)}
            ${cell(failing, failingBefore, String)}
          </tr>`;
        }).join("")}</tbody>
      </table>
      ${trail}
      <p class="fine">Each row is that evaluation's own server result. A highlighted figure differs from the run below it; the interface does not compute the difference.</p>`;
  } catch (error) {
    host.innerHTML = `<p class="panel__k">Reconciliations</p>${errorNotice(error, { retry: "Try again" })}`;
    wireRetry(() => fillEvaluations(data));
  }
}

/* The server's correction preview, read on demand. Preview only: nothing is stored. */
export async function fillCorrectionPreview(data) {
  const host = document.querySelector("[data-corr-preview]");
  if (!host) return;
  try {
    const preview = await api.correctionPreview(data.loan.loan_id);
    if (!document.body.contains(host)) return;
    const changes = preview.policy_preview?.changes || [];
    const refused = preview.policy_preview && preview.policy_preview.allowed === false;
    host.innerHTML = `<p class="panel__k">Impact preview · computed by the server for v${esc(preview.expected_version ?? data.loan.version)}</p>
      ${changes.length ? changesTable(changes, { caption: "If this correction is proposed and then approved by another person", after: "After approval" }) : `<p class="fine">The server's preview changes no value on this version.</p>`}
      ${refused ? `<p class="impact__warn">The server's policy would refuse this correction: ${esc((preview.policy_preview.reasons || []).join("; ") || "no reason given")}.</p>` : ""}
      <p class="fine">${esc(preview.note || "Preview only; nothing was stored.")} After approval the server creates a new version and the case must be reconciled again.</p>`;
  } catch (error) {
    host.innerHTML = `<p class="panel__k">Impact preview</p>${errorNotice(error, { retry: "Try again" })}`;
    wireRetry(() => fillCorrectionPreview(data));
  }
}

const TIMELINE_KIND = {
  case: "Case", document: "Document", financial: "Financial", evidence: "Evidence",
  investigation: "Investigation", resolution: "Resolution", audit: "Record",
};

function timelineEvent(event, loanId) {
  const d = event.details || {};
  const at = event.occurred_at_utc || event.occurred_at;
  const actions = [];
  const doc = d.artifact_id;
  const scroll = [];
  switch (event.event_type) {
    case "loan.created":
      return { kind: "case", title: "Case opened", body: `Loan Estimate baseline recorded${d.version ? ` at v${d.version}` : ""}.` };
    case "loan.draft_updated":
      return { kind: "financial", title: "Draft terms updated", body: "A draft version was recorded before a disclosure governed the case.", revision: d.version };
    case "artifact.quarantined":
      return { kind: "document", title: "Document received", body: `${titleCase(String(d.kind || "document").replaceAll("_", " "))} queued for extraction${d.size_bytes ? ` · ${Math.round(d.size_bytes / 1024)} KB` : ""}.`, doc };
    case "artifact.applied":
      return { kind: "document", title: "Document applied", body: `${plural(d.fields || 0, "extracted field")} committed to the case${(d.reasons || []).length ? ` · ${d.reasons.join("; ")}` : ""}.`, doc };
    case "artifact.evidence_only":
      return { kind: "document", title: "Evidence recorded", body: "Kept as supporting evidence; no committed value changed.", doc };
    case "artifact.rejected":
      return { kind: "document", title: "Document refused", body: (d.reasons || []).join("; ") || "The server refused this intake.", doc };
    case "artifact.intake_failed":
      return { kind: "document", title: "Document could not be read", body: d.reason || "Send the same file again.", doc };
    case "artifact.set_aside":
      return { kind: "document", title: "Upload set aside", body: "The accepted Closing Disclosure was sent again.", doc };
    case "evaluation.completed": {
      const failing = d.failing_rules || [];
      const action = failing.length ? `. Not cleared: ${failing.map(ruleTitle).join(", ")}` : ". Every check is clear";
      return { kind: "financial", title: "Deterministic reconciliation", body: `${titleCase(d.status || "Evaluated")}${d.loan_version ? ` at v${d.loan_version}` : ""}${action}.`, scroll: "evals", revision: d.loan_version };
    }
    case "proposal.created":
      return { kind: "resolution", title: "Correction proposed", body: `${titleCase(String(d.action_type || "Proposal").replaceAll("_", " "))} awaiting an independent decision.`, link: `#/loans/${loanId}/correction` };
    case "proposal.expired":
      return { kind: "resolution", title: "Proposal expired", body: "The intent expired before a decision; it cannot be approved.", link: `#/loans/${loanId}/correction` };
    case "task.created":
    case "task.invited":
      return { kind: "evidence", title: "Evidence requested", body: `${titleCase(String(d.kind || "Evidence").replaceAll("_", " "))} request issued to one counterparty.`, link: `#/loans/${loanId}/requests` };
    case "task.validated":
      return { kind: "evidence", title: "Counterparty evidence validated", body: "A submission created a new version; the server must reassess it.", link: `#/loans/${loanId}/requests` };
    case "agent.run.authorized":
      return { kind: "investigation", title: "Investigation authorized", body: "A human authorized a read-only Evidence Review run.", link: `#/loans/${loanId}/agent` };
    case "agent.run.completed":
      return { kind: "investigation", title: "Investigation completed", body: `${plural(d.invocations || 0, "capability call")}${d.report_hash ? ` · report ${String(d.report_hash).slice(0, 12)}…` : ""}.`, link: `#/loans/${loanId}/agent` };
    case "agent.run.failed":
      return { kind: "investigation", title: "Investigation failed", body: d.reason || "The run ended without a saved report.", link: `#/loans/${loanId}/agent` };
    case "decision.recorded":
      return { kind: "resolution", title: "Human decision recorded", body: `${titleCase(String(d.disposition || "Decision"))} · ${String(d.reason_code || "no reason code").replaceAll("_", " ")}.`, link: `#/loans/${loanId}/correction` };
    case "organization.admin_invited":
    case "organization.member_invited":
    case "organization.invitation_accepted":
    case "task.access_invited":
      return { kind: "case", title: titleCase(String(event.event_type).split(".").pop().replaceAll("_", " ")), body: "Access was granted through the workspace's invitation flow." };
    default:
      return { kind: "audit", title: eventTitle(event.event_type), body: "" };
  }
}

function transactionTimeline(data) {
  const events = [...data.audit].sort((a, b) => Number(b.seq) - Number(a.seq));
  const versions = data.loan.versions || [];
  const orders = {};
  const items = events.map((event) => {
    const entry = timelineEvent(event, data.loan.loan_id);
    const key = entry.kind;
    orders[key] = (orders[key] || 0) + 1;
    const actions = [];
    if (entry.doc) actions.push(`<button class="btn btn--quiet" type="button" data-txn-doc="${esc(entry.doc)}">Inspect document</button>`);
    if (entry.link) actions.push(`<a class="btn btn--quiet" href="${esc(entry.link)}">Open ${esc(entry.kind === "evidence" ? "requests" : entry.kind === "investigation" ? "investigation" : "correction")}</a>`);
    if (entry.scroll) actions.push(`<button class="btn btn--quiet" type="button" data-txn-scroll="${esc(entry.scroll)}">Financial detail</button>`);
    if (versions.some((record) => record.version === entry.revision) && versions.some((record) => record.version < entry.revision)) {
      actions.push(`<button class="btn btn--quiet" type="button" data-txn-revision="${esc(entry.revision)}">Compare v${esc(entry.revision)}</button>`);
    }
    return `<li class="txn__item" data-txn-kind="${esc(entry.kind)}">
      <div class="txn__when"><time datetime="${esc(event.occurred_at_utc || event.occurred_at || "")}">${esc(dateTime(event.occurred_at_utc || event.occurred_at))}</time>
        <span class="txn__kind">${esc(TIMELINE_KIND[entry.kind] || "Record")}</span><span class="mono fine">#${esc(event.seq)}</span></div>
      <div class="txn__what"><h3>${esc(entry.title)}</h3>
        ${entry.body ? `<p>${esc(entry.body)}</p>` : ""}
        <p class="fine">${esc(actorName(event.actor_ref, data.actorNames))}</p>
        ${actions.length ? `<div class="txn__actions">${actions.join("")}</div>` : ""}
        <details class="tech"><summary>Audit receipt</summary><pre>${esc(JSON.stringify(event, null, 2))}</pre></details>
      </div></li>`;
  }).join("");
  const filters = ["all", ...Object.keys(orders)];
  return `<section class="txn" aria-label="Transaction timeline">
    <div class="txn__head">
      <div><p class="panel__k">Transaction timeline</p><h2>How this closing file evolved</h2>
        <p class="fine">Newest first. Each entry is an authoritative server record; documents, financial results, investigations and decisions are linked to their records.</p></div>
      <label class="field txn__filter"><span>Show</span>
        <select data-timeline-filter>${filters.map((kind) => `<option value="${esc(kind)}">${esc(kind === "all" ? "All events" : TIMELINE_KIND[kind] || kind)} (${esc(kind === "all" ? events.length : orders[kind])})</option>`).join("")}</select></label>
    </div>
    ${items ? `<ol class="txn__list">${items}</ol>` : `<p class="quiet">No transaction events have been recorded yet.</p>`}
  </section>`;
}

export function history(data) {
  const events = [...data.audit].sort((a, b) => Number(b.seq) - Number(a.seq));
  const decisions = data.proposals.filter((proposal) => ["APPROVED", "REJECTED"].includes(proposal.status));
  return `<div class="hist">
    <section class="hist__main">
      <header class="hist__head">
        <div><p class="kicker">Transaction history</p><h2>Closing review record</h2>
          <p>Check the audit trail and save the current findings, supporting records and decisions together.</p></div>
        <button class="btn" type="button" data-action="verify">Verify chain</button>
        <button class="btn btn--primary" type="button" data-action="package">Download review</button>
      </header>
      <div id="verify-output" role="status" aria-live="polite"></div>
      ${revisionComparison(data)}
      ${versionsTable(data)}
      <section class="evals" data-evals aria-live="polite"><p class="panel__k">Reconciliations</p><p class="fine">Reading the evaluations recorded on this case…</p></section>
      ${transactionTimeline(data)}
    </section>
    <aside class="hist__side">
      <section class="panel">
        <p class="panel__k">Recorded decisions</p>
        ${decisions.length ? decisions.map((proposal) => `<div class="decision">
          <p><strong>${esc(titleCase(proposal.status))}</strong> · ${esc(titleCase(proposal.action_type))}</p>
          <p class="fine">${proposalPeople(proposal, data.actorNames)}</p>
          <p class="fine">Prepared on v${esc(proposal.expected_version)}</p>
          <details class="tech"><summary>Decision identifiers</summary>
            <p class="mono fine">Proposal ${esc(proposal.proposal_id)}<br>Proposer ${esc(proposal.intent?.proposed_by || proposal.created_by)}<br>Reviewer ${esc(proposal.decision?.actor_principal_id || "—")}<br>Audit receipt <span data-recorded-receipt>${esc(proposal.decision?.audit_event_id || "—")}</span></p>
          </details>
        </div>`).join("") : `<p class="quiet">No decision has been recorded on this case.</p>`}
      </section>
      <section class="panel">
        <p class="panel__k">Case identifiers</p>
        <dl class="corr__figs">
          <div><dt>Case</dt><dd class="mono">${esc(data.loan.external_ref)}</dd></div>
          <div><dt>Loan id</dt><dd class="mono">${esc(data.loan.loan_id)}</dd></div>
          <div><dt>Version</dt><dd>v${esc(data.loan.version)}</dd></div>
          <div><dt>State digest</dt><dd class="mono">${esc(String(data.loan.state_digest || "").slice(0, 18))}…</dd></div>
          <div><dt>Rule pack</dt><dd class="mono">${esc(data.evaluation?.rule_pack_id || "—")}</dd></div>
        </dl>
        <p class="fine">Technical identifiers stay in the record, not in the primary interface language.</p>
      </section>
    </aside>
  </div>`;
}


/* ── counterparty access revocation ─────────────────────────────────────── */

/* Offered only to an account the server reports as holding `task.revoke_access`
 * (closing role, human only). This is not the authorization itself: the write
 * is authorized again by the server, which is the boundary. */
function revokeControl(task, loan) {
  if (!can("task.revoke_access")) return "";
  if (task.access_revoked || task.state === "EXPIRED") return "";
  const count = (task.submissions || []).length;
  return `<div class="req__foot">
    <p class="fine">Ending access keeps the request's record, its submissions and its audit receipts.</p>
    <button class="linkish linkish--danger" type="button" data-revoke="${esc(task.task_id)}"
      data-kind="${esc(task.kind)}" data-case="${esc(loan.external_ref || "")}"
      data-assignee="${esc(task.assignee_principal_id || "")}" data-submissions="${esc(count)}"
      data-state="${esc(task.state)}">Revoke access</button>
  </div>`;
}

function revokeSheet(button) {
  const data = button.dataset;
  const name = taskName({ kind: data.kind, state: data.state });
  const count = Number(data.submissions || 0);
  sheet({
    title: "Revoke access to this request?",
    width: "620px",
    body: `<dl class="corr__figs">
        <div><dt>Request</dt><dd class="mono">${esc(data.revoke)}</dd></div>
        <div><dt>Case</dt><dd>${esc(data.case || "—")}</dd></div>
        <div><dt>Counterparty</dt><dd class="mono">${esc(data.assignee || "—")}</dd></div>
        <div><dt>Submissions preserved</dt><dd class="num">${esc(count)}</dd></div>
      </dl>
      <p><b>${esc(name)}</b> can no longer be read or submitted to by that account. The request ends as <span class="mono">EXPIRED</span> and is reported as revoked, not merely lapsed.</p>
      <p>What stays: the ${esc(plural(count, "submission"))} already received, the loan and its version history, and every audit receipt. Lender staff keep reading all of it.</p>
      <p class="fine">If the account exists only for this request, the server also deactivates it and revokes its sessions. An organization-level counterparty keeps its other requests and stays signed in.</p>
      <label class="field"><span>Reason (optional, recorded in the audit receipt)</span>
        <input name="reason" maxlength="200" placeholder="Request withdrawn by the closing team"></label>`,
    confirm: "Revoke access",
    tone: "danger",
    onConfirm: async ({ dialog }) => {
      const reason = dialog.querySelector('[name="reason"]')?.value.trim() || null;
      const result = await api.revokeTaskAccess(data.revoke, { reason });
      if (result.already_revoked) {
        toast("This request had already been revoked", "warn");
      } else {
        toast("Access revoked on the server", "warn");
      }
      sheet({
        title: result.already_revoked ? "Access was already revoked" : "Access revoked",
        body: `<p>${result.already_revoked
          ? "The server reports this request was already revoked, so nothing further was written. Its record is unchanged."
          : "The server ended this counterparty's access and appended a receipt to the audit chain. No financial figure changed."}</p>
          <dl class="corr__figs">
            <div><dt>Request</dt><dd class="mono">${esc(result.task_id || data.revoke)}</dd></div>
            <div><dt>State</dt><dd>${badge(titleCase(result.state || "EXPIRED"), "mute")}</dd></div>
            <div><dt>Submissions preserved</dt><dd class="num">${esc(result.submissions_preserved ?? count)}</dd></div>
            <div><dt>Membership deactivated</dt><dd>${result.membership_deactivated ? "Yes — the account existed for this request" : "No — the account keeps its other work"}</dd></div>
            <div><dt>Sessions revoked</dt><dd class="num">${esc(result.sessions_revoked ?? 0)}</dd></div>
            <div><dt>Invitations withdrawn</dt><dd class="num">${esc(result.invitations_revoked ?? 0)}</dd></div>
          </dl>
          <p class="fine">${result.access_revoked_at ? `Revoked ${esc(dateTime(result.access_revoked_at))}. ` : ""}The counterparty cannot read or submit to this request; unrelated tasks are untouched.</p>
          ${result.audit_receipt ? `<details class="tech"><summary>Audit receipt</summary><pre>${esc(JSON.stringify(result.audit_receipt, null, 2))}</pre></details>` : ""}`,
        cancel: "Close",
        closeOnly: true,
      });
      await reloadCase("requests");
    },
  });
}

/* ── record controls ────────────────────────────────────────────────────── */

export function wireRecord() {
  document.querySelectorAll("[data-receipt]").forEach((button) => {
    button.addEventListener("click", async () => {
      const url = button.dataset.receipt || `/v1/tasks/${encodeURIComponent(button.dataset.task)}/submissions/${encodeURIComponent(button.dataset.submission)}`;
      const load = async () => {
        try {
          const receipt = await api.receipt(url);
          sheet({
            title: "Server receipt",
            width: "680px",
            body: `<p class="fine">Read from the server's receipt route for request <span class="mono">${esc(button.dataset.task)}</span>. It is not a copy kept by this browser, so a fresh session can reopen it.</p>
              ${receiptMarkup([receipt])}`,
            cancel: "Close",
            closeOnly: true,
          });
        } catch (error) {
          const failed = sheet({ title: "Receipt not available", body: errorNotice(error, { retry: "Try again" }), cancel: "Close", closeOnly: true });
          wireRetry(() => { failed.close(); return load(); });
        }
      };
      await busy(button, load);
    });
  });

  document.querySelectorAll("[data-revoke]").forEach((button) => {
    button.addEventListener("click", () => revokeSheet(button));
  });
}
