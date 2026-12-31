/* Independent approval.
 *
 * The approver sees the current values, the proposed values, the reason, the
 * evidence and the proposal's freshness. Both controls call the documented
 * decision endpoint; "Reject" is a real REJECT, not a dialog dismissal.
 */
import {
  api, comp, esc, me, canDecide, money, percent, plainMoney, shortDate, titleCase, readinessLabel,
  badge, toneFor, paint, skeleton, errorNotice, wireRetry, sheet, toast, notice,
  plural, proposalChanges, loanBundle, busy, showTop, statusBadge, findingHeadline, ruleTitle, actorName, showing,
} from "../core.js";
import { changeLabel, changeValue, changesTable, fieldLabel, snapshotValue } from "../presentation.js";

/* Values at three moments, all server-reported: when the proposal was written, on the case now,
 * and what the proposal would set. Applied values exist only after approval and are shown then. */
function valuesTable(proposal, loan) {
  const recorded = proposal.preview?.changes || [];
  if (!recorded.length) return "";
  const drift = recorded.some((change) => String(snapshotValue(loan, change.path)) !== String(change.before));
  return `<table class="dt dt--decision dt--values">
    <caption class="sr-only">Values when proposed, on the case now, and proposed</caption>
    <thead><tr><th>Value</th><th class="num">When proposed · v${esc(proposal.expected_version)}</th><th class="num">On the case now · v${esc(loan.version)}</th><th class="num">Proposed</th></tr></thead>
    <tbody>${recorded.map((change) => {
      const now = snapshotValue(loan, change.path);
      const moved = String(now) !== String(change.before);
      return `<tr${moved ? ' class="is-drift"' : ""}><th scope="row" data-label="Value">${esc(changeLabel(change.path))}</th>
        <td data-label="When proposed" class="num">${esc(changeValue(change.path, change.before))}</td>
        <td data-label="On the case now" class="num">${esc(changeValue(change.path, now))}${moved ? ` <span class="chg-mark chg-mark--changed">changed since</span>` : ""}</td>
        <td data-label="Proposed" class="num dec__after">${esc(changeValue(change.path, change.after))}</td></tr>`;
    }).join("")}</tbody>
  </table>
  <p class="fine">${drift ? "A current value differs from the value the proposal was written against; the server will refuse the decision as stale." : "Every current value still matches the value the proposal was written against."}
    Proposed values are the server's own preview of the typed operations. Nothing is applied until the decision succeeds.</p>`;
}

/* The engine takes the finance charge and amount financed from the payments and the disclosure's fees; the cure
 * credit is not an input (arbiter/rules.py computed_terms), so the two can move by different amounts. */
function creditNote(proposal, findings, required) {
  const credit = proposal.intent?.ops?.find((op) => op.op === "set_cure_credit")?.amount_minor;
  const cure = findings.find((finding) => finding.rule_id === "TRID_CURE")?.intermediates || {};
  const { zero_tolerance_minor: zero, ten_percent_excess_minor: ten } = cure;
  const move = (key) => {
    const change = proposal.preview?.changes?.find((entry) => entry.path === `disclosures.cd.disclosed.${key}`);
    return change?.before == null ? 0 : Math.abs(change.after - change.before);
  };
  const terms = move("finance_charge_minor");
  if (!credit || credit !== required || zero + ten !== required || !terms || terms !== move("amount_financed_minor") || terms === credit) return "";
  const parts = [zero && `${plainMoney(zero)} of increases in fees that may not rise`, ten && `${plainMoney(ten)} over the ten-percent limit`];
  return `<p class="fine" data-credit-note>${esc(`The ${plainMoney(credit)} credit covers ${parts.filter(Boolean).join(" and ")}. It is separate from the finance charge and amount financed, which the disclosure had wrong by ${plainMoney(terms)}.`)}</p>`;
}

const state = { selected: null, items: [], flash: null };
let decisionRequest = 0;

/* `flash` is the decision this person just recorded: { headline, html }. Any other visit starts without one. */
export async function viewApprovals(loanId, flash = null) {
  if (!showing("approvals")) return;
  state.flash = flash;
  if (!canDecide()) {
    paint(`<div class="page appr"><header class="i-head"><div><p class="kicker">Independent approval</p><h1>Approvals</h1></div></header>
      <div class="quiet quiet--box"><p>Approvals are not available to this account.</p>
      <p class="fine">The server grants decision permission to the independent approver role. Visibility is not the boundary.</p></div></div>`);
    return;
  }
  paint(skeleton(4));
  try {
    const page = await api.approvals();
    if (!showing("approvals")) return;
    /* A proposal written against an older version is still shown, marked stale:
     * hiding it would make the queue disagree with the record. */
    const items = (page.items || []).filter((item) => /^(PENDING|STALE)/.test(String(item.status || "")));
    state.items = items;
    if (!items.length) {
      state.selected = null;
      paint(emptyPage());
      return;
    }
    if (loanId) {
      const match = items.find(item => item.loan_id === loanId && item.status === "PENDING_REVIEW");
      if (!match) {
        paint('<div class="page appr"><h1>No current proposal in this queue for that case</h1><a class="btn" href="#/approvals">All decisions</a></div>');
        return;
      }
      state.selected = match.proposal_id;
    }
    if (!items.some((item) => item.proposal_id === state.selected)) state.selected = items[0].proposal_id;
    await render();
  } catch (error) {
    if (!showing("approvals")) return;
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewApprovals(loanId, flash));
  }
}

function emptyPage() {
  if (comp === "ledger") {
    return `<div class="page appr appr--l">
      <header class="l-folio"><p>Verdict · decisions</p><p>No pending proposals</p></header>
      ${state.flash ? `<div id="appr-flash">${state.flash.html}</div>` : ""}
      <div class="l-lead">
        <div class="l-lead__copy"><p class="kicker">Independent approval</p>
          <h1>${state.flash ? esc(state.flash.headline) : "No proposal is waiting for a decision."}</h1>
          <p class="deck">A proposal appears here when a closer submits a correction against the current case version.
            You see its financial effect and evidence; you cannot draft it, and the proposer cannot decide it.</p>
          <a class="btn" href="#/loans">Read the portfolio</a></div>
        <aside class="l-lead__figs"><p><span>Pending</span><strong>0</strong></p>
          <p><span>Decisions today</span><strong>—</strong></p>
          <p><span>Authority</span><strong class="num--sm">Approver</strong></p></aside>
      </div>
    </div>`;
  }
  return `<div class="page appr appr--i">
    <header class="i-head"><div><p class="kicker">Independent approval</p><h1>${state.flash ? esc(state.flash.headline) : "No proposal is waiting."}</h1>
      <p class="lede">${state.flash ? "Nothing else is waiting for you." : "A proposal appears here when a closer submits a correction. You decide it; you do not draft it."}</p></div></header>
    ${state.flash ? `<div id="appr-flash">${state.flash.html}</div>` : ""}
    <div class="appr-empty">
      <div class="quiet quiet--box"><p>The queue is clear.</p><p class="fine">Read the portfolio or the audit record while you wait.</p>
        <a class="btn" href="#/loans">Open portfolio</a></div>
      <aside class="appr-empty__note">
        <p class="panel__k">The independent check</p>
        <p>One person prepares the correction; a different person decides it. The server checks that the case has not changed since, and that you may decide, before it records anything.</p>
        <p class="fine">Approval applies the operation and advances the case. Rejection records a reason and changes no figure. Neither releases funds.</p>
      </aside>
    </div>
  </div>`;
}

async function render() {
  paint(comp === "ledger" ? ledgerLayout() : instrumentLayout());
  wireQueue();
  await paintDecision();
}

function queueList(ledger = false) {
  return `<div class="appr-queue${ledger ? " appr-queue--l" : ""}">
    ${state.items.map((item) => `<button type="button" class="appr-item${item.proposal_id === state.selected ? " is-selected" : ""}" data-select="${esc(item.proposal_id)}" aria-pressed="${item.proposal_id === state.selected}">
      <span class="appr-item__ref">${esc(item.external_ref || "Case")}</span>
      <span class="appr-item__what">${esc(titleCase(item.action_type))} <span class="fine">v${esc(item.expected_version)}</span></span>
      <span class="appr-item__state">${badge(titleCase(item.status || ""), toneFor(item.status))}</span>
    </button>`).join("")}
  </div>`;
}

function instrumentLayout() {
  return `<div class="page appr appr--i">
    ${state.flash ? `<div id="appr-flash">${state.flash.html}</div>` : ""}
    <header class="i-head">
      <div><p class="kicker">Decisions · ${esc(plural(state.items.length, "proposal"))}</p>
        <h1>Independent approval</h1>
        <p class="lede">You decide corrections another person prepared. Approval applies the operation and advances the case; rejection records a reason and changes no figure.</p></div>
    </header>
    <div class="appr-grid">
      <aside class="appr-list">
        <div class="panel__head"><h2>Pending</h2><span>${esc(state.items.length)}</span></div>
        ${queueList()}
        <p class="fine">A proposal written against an older version is shown as stale and cannot be decided.</p>
      </aside>
      <div id="decision" class="appr-decision"></div>
    </div>
  </div>`;
}

function ledgerLayout() {
  return `<div class="page appr appr--l">
    ${state.flash ? `<div id="appr-flash">${state.flash.html}</div>` : ""}
    <header class="l-folio"><p>Verdict · decisions</p><p>${esc(plural(state.items.length, "pending proposal"))}</p></header>
    <div class="l-lead l-lead--compact">
      <div class="l-lead__copy"><p class="kicker">Independent approval</p>
        <h1>The decision is separate from the preparation.</h1>
        <p class="deck">A proposal is a set of typed operations against one case version. Approving applies them and
          writes a receipt; rejecting records why and leaves the figures untouched. Neither is funding.</p></div>
      <aside class="l-lead__figs"><p><span>Pending</span><strong>${esc(state.items.length)}</strong></p>
        <p><span>Your role</span><strong class="num--sm">Approver</strong></p></aside>
    </div>
    <section class="l-sheet l-sheet--queue">
      <div class="l-col__head"><h2>Register of pending proposals</h2><span>Select one to examine</span></div>
      ${queueList(true)}
    </section>
    <div id="decision" class="appr-decision appr-decision--l"></div>
  </div>`;
}

function wireQueue() {
  document.querySelectorAll("[data-select]").forEach((button) => {
    button.addEventListener("click", async () => {
      state.selected = button.dataset.select;
      state.flash = null;
      document.querySelectorAll("[data-select]").forEach((other) => {
        const chosen = other.dataset.select === state.selected;
        other.classList.toggle("is-selected", chosen);
        other.setAttribute("aria-pressed", String(chosen));
      });
      await paintDecision(true);
    });
  });
}

async function paintDecision(scroll = false) {
  const host = document.getElementById("decision");
  if (!host) return;
  const request = ++decisionRequest;
  const current = () => host.isConnected && request === decisionRequest;
  const item = state.items.find((entry) => entry.proposal_id === state.selected);
  if (!item) { host.innerHTML = `<p class="quiet">Select a proposal.</p>`; return; }
  host.innerHTML = `<div class="loading" role="status">Reading the proposal and its case</div>`;
  try {
    const proposal = await api.proposal(item.proposal_id);
    if (!current()) return;
    const bundle = await loanBundle(proposal.loan_id);
    if (!current()) return;
    host.innerHTML = decisionSheet(proposal, bundle, item);
    wireDecision(proposal, bundle);
    fillDecisionReview(host, bundle.loan);
    if (scroll) host.scrollIntoView({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: "start",
    });
  } catch (error) {
    if (!current()) return;
    host.innerHTML = errorNotice(error, { retry: "Re-read the proposal" });
    wireRetry(() => paintDecision());
  }
}

function decisionSheet(proposal, { loan, evaluation, findings, tasks, actorNames }, queueItem) {
  const changes = proposalChanges(proposal, loan);
  const stale = proposal.expected_version !== loan.version;
  const mine = proposal.created_by === me().principal_id;
  const blocker = loan.unavailable_actions?.find((entry) => entry.proposal_id === proposal.proposal_id);
  const eligible = proposal.status === "PENDING_REVIEW" && queueItem.can_decide === true
    && loan.allowed_actions?.includes("DECIDE_PROPOSAL") && !blocker;
  const blockerMessage = blocker?.message || queueItem.decide_blocker_message || proposal.status_reason
    || "The server did not offer a decision for this proposal. Reopen the case for its current status.";
  const blocking = findings.filter((finding) => finding.status === "FAIL");
  const ledger = comp === "ledger";
  const ready = proposal.action_type === "READY_FOR_EXTERNAL_REVIEW";
  const amounts = evaluation?.amounts || {};
  const apr = evaluation?.apr || {};
  const shortfall = amounts.trid_cure_shortfall_minor;
  const ops = proposal.intent?.ops || [];
  const credit = ops.find((op) => op.op === "set_cure_credit")?.amount_minor;
  // A fee change in the same proposal can move the required credit, so only a credit on its own is compared.
  const excess = stale || amounts.trid_cure_minor == null || ops.some((op) => op.op === "set_fee_amount")
    ? 0 : credit - amounts.trid_cure_minor;
  const cd = loan.snapshot?.disclosures?.cd;
  const proposedBy = proposal.intent?.proposed_by;
  const expires = proposal.intent?.expires_at;
  const submitted = tasks.flatMap((task) => (task.submissions || []).map((submission) => ({ task, submission })));

  const open = tasks.filter((task) => ["CREATED", "INVITED"].includes(task.state)).length;
  const evidence = `
    <section class="dec__block">
      <h3>Evidence on the case</h3>
      ${blocking.length ? `<ul class="dec__findings">${blocking.map((finding) => `<li>
        <span class="fine">${esc(ruleTitle(finding.rule_id))}</span>
        <span>${esc(findingHeadline(finding, loan))}</span>
        <b class="num">${esc(finding.amount_minor ? plainMoney(finding.amount_minor) : "—")}</b></li>`).join("")}</ul>`
        : `<p class="quiet">${evaluation ? "No fee finding remains open on this version." : "A current evaluation is unavailable for this version."}</p>`}
      <p class="fine">${esc(plural(tasks.length, "counterparty request"))} on the case${tasks.length ? ` · ${esc(plural(tasks.reduce((n, task) => n + (task.submissions || []).filter((submission) => submission.state === "VALIDATED").length, 0), "validated submission"))}` : ""}.${open ? ` <b>${esc(plural(open, "request"))} still waiting for an answer.</b>` : ""}</p>
      ${submitted.length ? `<details class="dec__subs"><summary>Counterparty submission values · ${esc(plural(submitted.length, "submission"))}</summary>
        ${submitted.map(({ task, submission }) => `<div class="dec__sub">
          <p class="fine">${esc(titleCase(String(task.kind).replaceAll("_", " ")))} · ${esc(submission.state)} · <span class="mono">${esc(submission.submission_id || "—")}</span></p>
          <dl class="dec__facts">${Object.entries(submission.fields || {}).map(([key, value]) => `<div><dt>${esc(fieldLabel(key))}</dt><dd>${esc(changeValue(key, value))}</dd></div>`).join("") || "<div><dt>Fields</dt><dd>None recorded</dd></div>"}</dl>
        </div>`).join("")}</details>` : ""}
      <div data-dec-review><p class="fine">Checking the evidence review…</p></div>
      <dl class="dec__facts dec__facts--prov">
        <div><dt>Closing Disclosure</dt><dd>rev ${esc(cd?.revision ?? "—")}${cd?.source_artifact_id ? "" : " · no upload recorded"}</dd></div>
        <div><dt>Loan Estimate</dt><dd>rev ${esc(loan.snapshot?.disclosures?.le?.revision ?? "—")} · case baseline</dd></div>
      </dl>
      ${proposal.evaluation_id && evaluation && proposal.evaluation_id !== evaluation.evaluation_id ? `<p class="fine"><span class="chg-mark chg-mark--changed">The proposal's evaluation is not the latest</span></p>` : ""}
      <p><a class="linkish" href="#/loans/${esc(loan.loan_id)}">Open the full case examination →</a></p>
    </section>`;

  const eligibility = `
    <section class="dec__block">
      <h3>Freshness and eligibility</h3>
      <dl class="dec__facts">
        <div><dt>Proposal version</dt><dd>v${esc(proposal.expected_version)}</dd></div>
        <div><dt>Case version now</dt><dd${stale ? ' class="num--bad"' : ""}>v${esc(loan.version)}</dd></div>
        <div><dt>Decide by</dt><dd>${esc(expires ? new Date(expires).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" }) : "—")}</dd></div>
        <div><dt>Proposed by</dt><dd>${esc(mine ? "You" : actorName(proposedBy, "Another account", actorNames))}</dd></div>
      </dl>
      ${eligible ? notice("Eligible for your decision", "<p>The server lists this proposal as eligible for your decision.</p>", "ok")
        : notice("Decision unavailable", `<p>${esc(blockerMessage)}</p>`, "warn")}
    </section>`;

  const consequence = `<section class="dec__block dec__block--consequence">
    <h3>What the decision does</h3>
    <p>${ready
      ? "Approval confirms the file may move to external review. It does not fund the loan or certify compliance."
      : "Approval applies the proposed values above, makes a new version of the case and adds a receipt to the audit record. It does not fund the loan."}</p>
    <dl class="dec__facts dec__facts--result">
      <div><dt>Current version</dt><dd>v${esc(loan.version)}</dd></div>
      <div><dt>On approval</dt><dd>${ready ? "Readiness proposal applied" : `Case advances to v${esc(Number(loan.version) + 1)}`}</dd></div>
      <div><dt>On rejection</dt><dd>No figure changes; the record keeps the reason</dd></div>
      <div><dt>Release</dt><dd>${esc(loan.release_allowed ? "Reported allowed" : "Stays blocked outside Verdict")}</dd></div>
    </dl>
    <p>Rejection records your reason code, leaves every figure unchanged, and keeps the proposal in the record. A new proposal against the current version is then required.</p>
  </section>`;

  const controls = `<div class="dec__controls">
    <button class="btn btn--primary" type="button" data-approve ${eligible ? "" : "disabled"}>${ready ? "Confirm readiness" : "Approve proposal"}</button>
    <button class="btn btn--danger" type="button" data-reject ${eligible ? "" : "disabled"}>Reject proposal</button>
  </div>`;

  return `<article class="dec${ledger ? " dec--l" : ""}">
    <header class="dec__head">
      <div>
        <p class="kicker">Proposal ${esc(proposal.proposal_id)}</p>
        <h2>${esc(titleCase(proposal.action_type))} · ${esc(loan.external_ref || "Case")}</h2>
        <p class="dec__why">${esc(proposal.intent?.reason || "No reason was recorded with the proposal.")}</p>
      </div>
      <div class="dec__state">${badge(titleCase(proposal.status), toneFor(proposal.status))}${statusBadge(loan.readiness)}</div>
    </header>

    <div class="dec__brief" aria-label="Current financial picture behind the proposal">
      <div><span>Required cure</span><strong class="num">${esc(plainMoney(amounts.trid_cure_minor))}</strong></div>
      <div class="${shortfall == null ? "" : shortfall ? "is-bad" : "is-ok"}"><span>Outstanding shortfall</span><strong class="num">${esc(plainMoney(shortfall))}</strong></div>
      <div><span>Finance-charge understatement</span><strong class="num">${esc(plainMoney(amounts.finance_charge_understatement_minor))}</strong></div>
      <div><span>APR disclosed / computed</span><strong class="num">${esc(percent(apr.original_pct))} / ${esc(percent(apr.computed_pct))}</strong></div>
    </div>
    <p class="dec__brief-note">The proposal is reviewed against version v${esc(loan.version)}. Only the server's figures are shown.</p>

    <div class="dec__body">
      <section class="dec__block dec__block--wide">
        <h3>Values: when proposed, now and proposed</h3>
        ${valuesTable(proposal, loan) || (changes.length ? `<table class="dt dt--decision"><thead><tr><th>Value</th><th class="num">Current</th><th class="num">Proposed</th></tr></thead>
          <tbody>${changes.map((change) => `<tr><td data-label="Value">${esc(change.label)}</td>
            <td data-label="Current" class="num">${esc(change.before)}</td>
            <td data-label="Proposed" class="num dec__after">${esc(change.after)}</td></tr>`).join("")}</tbody></table>`
          : `<p class="quiet">This proposal contains no financial operation. It asks for readiness confirmation only.</p>`)}
        ${stale || ops.some((op) => op.op === "set_fee_amount") ? "" : creditNote(proposal, findings, amounts.trid_cure_minor)}
        ${excess > 0 ? notice("Check the credit", `<p>This credit is ${esc(plainMoney(excess))} more than the ${esc(plainMoney(amounts.trid_cure_minor))} required.</p>`, "warn") : ""}
      </section>
      ${evidence}
      ${eligibility}
      ${consequence}
    </div>

    ${controls}
    <div id="decision-status" role="status" aria-live="polite"></div>
    <details class="tech"><summary>Technical receipt</summary>
      <dl><dt>Intent hash</dt><dd class="mono">${esc(proposal.intent_hash || "—")}</dd>
        <dt>Expected state digest</dt><dd class="mono">${esc(proposal.expected_state_digest || "—")}</dd>
        <dt>Proposal evaluation</dt><dd class="mono">${esc(proposal.evaluation_id || "—")}</dd>
        ${evaluation ? `<dt>Current evaluation</dt><dd class="mono">${esc(evaluation.evaluation_id)} · ${esc(evaluation.status)}</dd>
        <dt>Calculation receipt</dt><dd class="mono">${esc(evaluation.calc_receipt_id || "—")}</dd>` : ""}
        <dt>Closing Disclosure upload</dt><dd class="mono">${esc(cd?.source_artifact_id || "no upload recorded")}</dd>
        ${cd?.source_sha256 ? `<dt>Upload sha256</dt><dd class="mono">${esc(cd.source_sha256)}</dd>` : ""}
        <dt>Proposed by</dt><dd class="mono">${esc(proposedBy || "—")}</dd>
        <dt>Operations</dt><dd><pre>${esc(JSON.stringify(proposal.intent?.ops || [], null, 2))}</pre></dd></dl>
      <p class="fine">Approve and reject both call the server's decision endpoint with this proposal's intent hash and expected version (v${esc(proposal.expected_version)}).</p>
    </details>
  </article>`;
}

function decisionReceipt(receipt, loanId) {
  if (!receipt?.event_id) return "";
  return `<p class="fine">Audit receipt <b class="mono" data-decision-receipt>${esc(receipt.event_id)}</b> ·
    <a href="#/loans/${esc(loanId)}/history">Open case history</a></p>
    <p class="fine mono" data-decision-hash>${esc(receipt.event_hash)}</p>`;
}

async function fillDecisionReview(host, loan) {
  const target = host.querySelector("[data-dec-review]");
  if (!target) return;
  try {
    const page = await api.agentRuns(loan.loan_id);
    const runs = (page.items || []).filter((run) => run.state === "COMPLETED"
      && (run.inference?.mode === "evidence_review" || run.network_name === "verdict-evidence-review"));
    if (!runs.length) {
      target.innerHTML = '<p class="fine">No saved Evidence Review on this case. The decision rests on the deterministic evaluation and counterparty evidence.</p>';
      return;
    }
    runs.sort((left, right) => String(right.created_at).localeCompare(String(left.created_at)));
    const latest = runs[0];
    const current = Number(latest.loan_version_at_start) === Number(loan.version);
    target.innerHTML = `<p class="fine">Evidence review: v${esc(latest.loan_version_at_start)} · ${current ? "current with this version" : "historical — the case has advanced"} · <a class="linkish" href="#/loans/${esc(loan.loan_id)}/agent">Open in the case →</a></p>`;
  } catch {
    target.innerHTML = '<p class="fine">Evidence review status is unavailable.</p>';
  }
}

/* The dialog closes first: closing it afterwards would put the focus back on the button it was opened from. */
async function showResult(close, flash) {
  close();
  await viewApprovals(undefined, flash);
  // With proposals left, the page heading is the queue's; the result is in the notice above it.
  if (location.hash.startsWith("#/approvals")) showTop(document.querySelector(".appr-empty") ? "h1" : "#appr-flash .notice__title");
}

function wireDecision(proposal, { loan }) {
  const status = document.getElementById("decision-status");
  const caseReference = esc(loan.external_ref || proposal.loan_id);

  // A refused or unanswered decision leaves the page behind the dialog possibly out of date.
  let outdated = false;
  const decide = (body) => api.decide(proposal.proposal_id, body).catch((error) => {
    outdated ||= error.status === 409 || error.status === 0;
    status.innerHTML = "";
    throw error;
  });
  const reread = async () => {
    if (!outdated) return;
    await viewApprovals();
    if (location.hash.startsWith("#/approvals")) showTop("h1");
  };

  document.querySelector("[data-approve]")?.addEventListener("click", () => {
    sheet({
      title: proposal.action_type === "READY_FOR_EXTERNAL_REVIEW" ? "Confirm readiness?" : "Approve this proposal?",
      body: `<p>${proposal.action_type === "READY_FOR_EXTERNAL_REVIEW"
        ? "This confirms the file may move to external review. It does not release funds."
        : "The server will apply the proposal's operations and advance the case version. This cannot be undone; a further correction would need its own proposal."}</p>
        <p class="fine">Case <strong>${caseReference}</strong> · version v${esc(proposal.expected_version)} · intent ${esc(String(proposal.intent_hash || "").slice(0, 20))}…</p>`,
      confirm: proposal.action_type === "READY_FOR_EXTERNAL_REVIEW" ? "Confirm readiness" : "Approve",
      tone: "primary",
      onCancel: reread,
      onConfirm: async ({ close }) => {
        status.innerHTML = `<div class="loading" role="status">Recording the decision</div>`;
        const result = await decide({
          decision: "APPROVE",
          expected_version: proposal.expected_version,
          intent_hash: proposal.intent_hash,
          expected_state_digest: proposal.expected_state_digest || null,
          reason_code: proposal.action_type === "READY_FOR_EXTERNAL_REVIEW" ? "READY_CONFIRMED" : "VERIFIED_CORRECTION",
        });
        // Say what the server did next by reading it back. Verdict's worker re-examines each committed version, so
        // wait (bounded) for that server evaluation rather than predicting its result here.
        const version = result.loan_version;
        const readinessDecision = proposal.action_type === "READY_FOR_EXTERNAL_REVIEW";
        let current = null;
        for (let attempt = 0; version && !readinessDecision && attempt < 10 && !current; attempt += 1) {
          const evaluations = await api.evaluations(proposal.loan_id).catch(() => null);
          current = (evaluations?.items || evaluations || []).find((item) => item.loan_version === version) || null;
          if (!current) await new Promise((resolve) => setTimeout(resolve, 600));
        }
        // What still holds the case is the server's own blocking reasons on the new version, never inferred here.
        const reread = readinessDecision || (current && current.status !== "REVIEW_READY") ? await api.loan(proposal.loan_id).catch(() => null) : null;
        const held = reread?.version === version ? (reread.blocking_reasons || []).map((entry) => entry.message).filter(Boolean) : [];
        const outcome = readinessDecision
          ? reread?.version === version
            ? `Case v${esc(version)} · ${esc(readinessLabel(reread.readiness))}. No financial terms changed.`
            : "Open the current case to check readiness."
          : !version
          ? "Open the case to see its current version and findings."
          : current
            ? `The server applied it as v${esc(version)} and re-examined that version: ${esc(readinessLabel(current.status))}.${held.length ? ` Still held by: ${held.map(esc).join("; ")}.` : ""}`
            : `The server applied it as v${esc(version)}. Its re-examination has not finished; the case shows the result when it does.`;
        const html = notice("Decision recorded by the server", `<p>${esc(titleCase(result.proposal_status || result.disposition || "APPROVED"))} on ${esc(loan.external_ref || "the case")}. ${outcome}</p>
          ${changesTable(proposal.preview?.changes || [], { caption: "Approved and applied values", before: "Before approval", after: "Approved" })}
          ${decisionReceipt(result.audit_receipt, proposal.loan_id)}
          <p class="fine">Release stays outside Verdict.${/^SYN-DEMO-/.test(loan.external_ref || "") ? " On the hosted demo, the public agent page reads its own copy of the sample cases and does not show this decision." : ""}</p>
          ${version ? `<p><a href="#/loans/${esc(proposal.loan_id)}/examine">Open ${esc(loan.external_ref || "the case")} at v${esc(version)} →</a></p>` : ""}`, "ok");
        toast("Decision recorded on the server", "ok");
        state.selected = null;
        const ref = loan.external_ref || "The case";
        await showResult(close, { headline: readinessDecision ? `${ref} is confirmed ready.` : `${ref}: correction approved.`, html });
        return false;
      },
    });
  });

  document.querySelector("[data-reject]")?.addEventListener("click", () => {
    sheet({
      title: "Reject this proposal?",
      body: `<p>The server records the rejection with your reason code. No figure changes. The proposer must prepare a new proposal against the current version.</p>
        <p class="fine">Case <strong>${caseReference}</strong> · version v${esc(proposal.expected_version)}</p>
        <label class="field"><span>Reason code</span>
          <select name="reason">
            <option value="EVIDENCE_INSUFFICIENT">Evidence insufficient</option>
            <option value="POLICY_CONCERN">Policy concern</option>
            <option value="OTHER">Other</option>
          </select></label>
        <p class="fine">This is a REJECT decision, not a dismissed dialog.</p>`,
      confirm: "Reject proposal",
      tone: "danger",
      onCancel: reread,
      onConfirm: async ({ dialog, close }) => {
        const reason_code = dialog.querySelector('[name="reason"]')?.value || "EVIDENCE_INSUFFICIENT";
        status.innerHTML = `<div class="loading" role="status">Recording the rejection</div>`;
        const result = await decide({
          decision: "REJECT",
          expected_version: proposal.expected_version,
          intent_hash: proposal.intent_hash,
          expected_state_digest: proposal.expected_state_digest || null,
          reason_code,
        });
        const html = notice("Proposal rejected by the server", `<p>The decision is recorded as ${esc(titleCase(result.proposal_status || result.disposition || "REJECTED"))} with reason ${esc(result.reason_code || reason_code)}. No figure changed.</p>
          ${decisionReceipt(result.audit_receipt, proposal.loan_id)}
          <p class="fine">The proposer must prepare a new proposal against the current version.</p>`, "warn");
        toast("Rejection recorded on the server", "warn");
        state.selected = null;
        await showResult(close, { headline: `${loan.external_ref || "The case"}: proposal rejected.`, html });
        return false;
      },
    });
  });
}
