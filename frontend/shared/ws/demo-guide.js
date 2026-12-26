/* The synthetic demonstration's guide inside the workspace.
 *
 * Present only when the API publishes GET /v1/demo/workspace (a local `tools/serve.py --demo`
 * workspace); otherwise nothing is added. It marks the workspace as synthetic and, for each prepared
 * case, reads the case's live server record (loan, latest evaluation, requests, proposals and, when the
 * next step is a correction, the server's correction preview) to say what is wrong, why the case is
 * held, who acts next, what evidence is outstanding, which amounts are affected and what the next
 * step changes. It computes nothing: every figure is the server's. */
import { api, apiOrigin, apartFromScreen as own } from "../../lib/api.js";
import { badge, canLoans, esc, findingHeadline, isPeer, me, plainMoney, readinessLabel, sheet, shortDate, toneFor } from "./core.js";
import { nextActionView, stageCopy } from "./guidance.js";
import { actionLabel, changesTable, taskName } from "./presentation.js";
import { ruleTitle } from "./screens/investigation-exam.js";

const ROLE_LABEL = {
  closer: "Closing specialist", approver: "Independent approver", org_admin: "Administrator",
  insurance_peer: "Insurer (counterparty)", title_peer: "Title agent (counterparty)", auditor: "Auditor",
  system: "Verdict's worker",
};
const STAGE = { examine: "Examine", evidence: "Evidence", approval: "Approval", intake: "Intake" };
const MISSING = {
  "disclosures.le": "Loan Estimate not yet recorded",
  "disclosures.cd": "Closing Disclosure not yet on the case",
  evaluation: "No examination on the current version",
};
const OPEN = new Set(["CREATED", "INVITED"]);

let workspace = null;

/* What the server's next step will change, in its own terms. Amount rows come from the server's
 * correction preview or the proposal's recorded preview; the sentence is fixed per action. */
const AFTER = {
  REQUEST_EVIDENCE: () => "The counterparty receives a scoped, expiring request for the permitted fields only. Nothing on the case changes until they submit.",
  SUBMIT_EVIDENCE: (s) => `The submission is recorded as untrusted evidence on a new version (v${s.loan.version + 1}). The closer re-runs reconciliation and the server decides the hazard-insurance check against the required coverage.`,
  UPLOAD_CLOSING_DISCLOSURE: (s) => `The worker parses the disclosure and applies it as v${s.loan.version + 1}; the server then examines it against the Loan Estimate and reports findings and amounts.`,
  UPLOAD_ARTIFACT: () => "The worker processes the new upload. Only an accepted disclosure becomes the document of record.",
  RUN_EVALUATION: (s) => `The server compares the Closing Disclosure with the Loan Estimate on v${s.loan.version}; its findings replace the current view.`,
  PROPOSE_CORRECTION: () => "A version-locked proposal is recorded with exactly these changes. Committed values stay as they are until a different person approves it.",
  DECIDE_PROPOSAL: (s) => `If approved, the changes commit as v${s.loan.version + 1} with an audit receipt and the case is examined again. If rejected, nothing changes. Release stays blocked either way.`,
  PROPOSE_READY_FOR_EXTERNAL_REVIEW: () => "An independent approver confirms the file may go to external review. Verdict never releases funds.",
};

function personaFor(role) {
  return workspace.personas.find((persona) => persona.role === role) || null;
}

function routeFor(item) {
  const tab = { examine: "examine", evidence: "requests", approval: "correction", intake: "documents" }[item.stage] || "examine";
  return `#/loans/${encodeURIComponent(item.loan_id)}/${tab}`;
}

/* A failed read rejects: fillLive then says the case could not be read, instead of reporting an empty record. */
async function readCase(item) {
  const loan = await own(() => api.loan(item.loan_id));
  const workflow = loan.workflow || {};
  const [evaluation, tasks, proposals] = await own(() => Promise.all([
    loan.latest_evaluation_id ? api.evaluation(loan.latest_evaluation_id) : null,
    api.tasks(item.loan_id).then((page) => page.items || []),
    api.proposals(item.loan_id).then((page) => page.items || []),
  ]));
  const preview = workflow.next_action_for_role === "PROPOSE_CORRECTION"
    ? await own(() => api.correctionPreview(item.loan_id)) : null;
  return { loan, workflow, evaluation, tasks, proposals, preview };
}

function heldBecause(state) {
  const { loan, evaluation, workflow } = state;
  const blocking = (evaluation?.findings || []).filter((finding) => finding.blocking);
  if (blocking.length) {
    return `<ul class="gfacts__list">${blocking.map((finding) => `<li><b>${esc(ruleTitle(finding.rule_id))}</b> ${badge(finding.status, toneFor(finding.status))}
      <span class="gfacts__line">${esc(findingHeadline(finding, loan))}</span></li>`).join("")}</ul>`;
  }
  const missing = (workflow.missing_information || []).map((name) => MISSING[name] || name);
  if (missing.length) return `<ul class="gfacts__list">${missing.map((text) => `<li>${esc(text)}</li>`).join("")}</ul>`;
  if (loan.readiness === "READY_FOR_EXTERNAL_REVIEW") return "<span>Nothing is held. The file is confirmed for external review.</span>";
  return `<span>No blocking finding on v${esc(loan.version)}.</span>`;
}

function amounts(state) {
  const totals = state.evaluation?.amounts;
  if (!totals) return `<span class="gfacts__none">None yet: no examination on v${esc(state.loan.version)}.</span>`;
  const row = (label, minor, tone = "") => `<div class="gamt${tone}"><span>${esc(label)}</span><b class="mono">${esc(plainMoney(minor))}</b></div>`;
  return `<div class="gamts">
    ${row("Required cure", totals.trid_cure_minor)}
    ${row("Recorded credit", state.loan.snapshot?.cure_credit_minor ?? 0)}
    ${row("Shortfall", totals.trid_cure_shortfall_minor, totals.trid_cure_shortfall_minor ? " is-short" : "")}
    ${row("Finance charge understated", totals.finance_charge_understatement_minor)}
  </div>`;
}

function evidence(state) {
  const lines = state.tasks.map((task) => {
    const submission = (task.submissions || []).at(-1);
    if (task.state === "VALIDATED") {
      return `${esc(taskName(task))} · validated${submission?.applied_version ? ` · applied as v${esc(submission.applied_version)}` : ""}`;
    }
    if (OPEN.has(task.state)) {
      return `${esc(taskName(task))} · requested from the ${esc(task.kind === "TITLE_FEE_REVISION" ? "title agent" : "insurer")} · awaiting submission · expires ${esc(shortDate(task.expires_at))}`;
    }
    return `${esc(taskName(task))} · ${esc(String(task.state || "").toLowerCase().replace(/_/g, " "))}`;
  });
  const hazard = (state.evaluation?.findings || []).find((finding) => finding.rule_id === "HAZARD_INSURANCE" && finding.blocking);
  if (hazard && !state.tasks.length) lines.push("Hazard-insurance binder required · not yet requested");
  if (!lines.length) return `<span class="gfacts__none">No counterparty evidence is required${state.evaluation ? "" : " yet"}.</span>`;
  return `<ul class="gfacts__list">${lines.map((line) => `<li>${line}</li>`).join("")}</ul>`;
}

function afterNext(state) {
  const action = state.workflow.next_action_for_role;
  const text = AFTER[action]?.(state);
  let table = "";
  if (action === "PROPOSE_CORRECTION" && state.preview?.policy_preview?.changes?.length) {
    table = changesTable(state.preview.policy_preview.changes, { caption: "Server correction preview · nothing stored yet" });
  }
  if (action === "DECIDE_PROPOSAL") {
    const pending = state.proposals.find((proposal) => String(proposal.status || "").startsWith("PENDING"));
    if (pending?.preview?.changes?.length) table = changesTable(pending.preview.changes, { caption: `Proposal ${pending.proposal_id} · locked to v${pending.expected_version}` });
  }
  if (!text) return "<span>Nothing further is assigned. Release stays outside Verdict.</span>";
  return `<p>${esc(text)}</p>${table}`;
}

function liveFacts(item, state) {
  const next = nextActionView(state.workflow);
  const role = state.workflow.responsible_role;
  const persona = personaFor(role);
  const who = role === "system"
    ? "Verdict's worker (no person needs to act)"
    : persona ? `${persona.display_name} · ${ROLE_LABEL[persona.role] || persona.role}`
    : !role || role === "none" ? (state.loan.readiness === "READY_FOR_EXTERNAL_REVIEW" ? "None — review complete" : "No action assigned")
    : ROLE_LABEL[role] || role;
  // The seeded title describes where the case started; once the server moves it on, say where it is now.
  const awaiting = state.workflow.awaiting || [];
  const now = awaiting.length ? `Waiting on ${persona ? persona.display_name : ROLE_LABEL[role] || role}`
    : next.raw ? `Next: ${next.raw === "DECIDE_PROPOSAL" ? "Decide the correction" : actionLabel(next.raw, next.label)} · ${persona ? persona.display_name : ROLE_LABEL[role] || role}`
    : stageCopy(state.workflow.stage, state.workflow);
  return {
    now,
    head: `<span class="gcase__stage">${esc(stageCopy(state.workflow.stage, state.workflow))}</span>
      ${badge(readinessLabel(state.loan.readiness), toneFor(state.loan.readiness))}
      <span class="mono gcase__ver">v${esc(state.loan.version)}</span>`,
    facts: `<dl class="gfacts">
      <div><dt>Held because</dt><dd>${heldBecause(state)}</dd></div>
      <div><dt>Amounts affected</dt><dd>${amounts(state)}</dd></div>
      <div><dt>Evidence</dt><dd>${evidence(state)}</dd></div>
      <div><dt>Who acts</dt><dd><b>${esc(who)}</b>${next.raw ? ` · ${esc(actionLabel(next.raw, next.label))}` : ""}</dd></div>
      <div><dt>After that step</dt><dd>${afterNext(state)}</dd></div>
    </dl>`,
  };
}

function caseRow(item, index) {
  return `<li class="gcase" data-guide-row="${index}">
    <div class="gcase__top">
      <span class="guide__n">${String(index + 1).padStart(2, "0")}<small>${esc(STAGE[item.stage] || item.stage)}</small></span>
      <div class="gcase__id">
        <p class="guide__ref"><span class="mono">${esc(item.external_ref)}</span> <span data-guide-title>Checking status…</span></p>
        <p class="gcase__state" data-guide-head></p>
      </div>
      <div class="guide__act"><a class="btn" href="${esc(routeFor(item))}" data-guide-open>Open ${esc(item.external_ref)}</a></div>
    </div>
    <div class="gcase__body" data-guide-body><p class="fine">Reading the case record…</p></div>
  </li>`;
}

function guideBody() {
  return `<div class="guide">
    <p class="guide__lede">These four synthetic files show what needs attention and who can act. Figures come from each current file. Verdict never releases funds.</p>
    <ol class="guide__cases">${workspace.cases.map(caseRow).join("")}</ol>
    <p class="fine">To use another demo account, sign out first.</p>
  </div>`;
}

async function fillLive(root) {
  await Promise.all(workspace.cases.map(async (item, index) => {
    const row = root.querySelector(`[data-guide-row="${index}"]`);
    if (!row) return;
    try {
      const view = liveFacts(item, await readCase(item));
      row.querySelector("[data-guide-head]").innerHTML = view.head;
      const title = row.querySelector("[data-guide-title]");
      title.textContent = view.now || "Review this case";
      row.querySelector("[data-guide-body]").innerHTML = view.facts;
    } catch {
      row.querySelector("[data-guide-title]").textContent = "Status unavailable";
      row.querySelector("[data-guide-body]").innerHTML = `<p class="fine">This case could not be read just now. Open it for the full record.</p>`;
    }
  }));
}

function openGuide() {
  const { close, dialog: root } = sheet({ title: "Synthetic demonstration", body: guideBody(), cancel: "Close", closeOnly: true, width: "880px" });
  root.querySelectorAll("[data-guide-open]").forEach((link) => link.addEventListener("click", () => close()));
  root.classList.add("guide-sheet");
  root.querySelector(".sheet__head").append(root.querySelector("[data-close]"));
  root.querySelector(".sheet__foot").remove();
  fillLive(root);
}

export async function mountDemoGuide() {
  if (isPeer() || !canLoans()) return;
  try {
    const response = await fetch(`${apiOrigin}/v1/demo/workspace`, { headers: { Accept: "application/json" }, credentials: "include", cache: "no-store" });
    if (!response.ok) return;
    workspace = await response.json();
  } catch {
    return;
  }
  if (!workspace?.synthetic || workspace.status !== "ready" || workspace.tenant_id !== me().tenant_id) return;
  const host = document.querySelector(".strip__right") || document.querySelector(".mast__account");
  if (!host || host.querySelector("[data-demo-guide]")) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "demo-flag";
  button.dataset.demoGuide = "";
  button.innerHTML = `<i aria-hidden="true"></i><span class="demo-flag__t">Synthetic demo</span> <b>Guide</b>`;
  button.setAttribute("aria-label", "Synthetic demo guide");
  button.setAttribute("aria-haspopup", "dialog");
  button.addEventListener("click", openGuide);
  host.prepend(button);
}
