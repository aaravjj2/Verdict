/* Two dashboard compositions over the same data.
 *
 * Instrument: a working instrument. Personal action queue and the case under
 * tension lead; portfolio and receipts are subordinate.
 *
 * Ledger: a daily record. A lead case with figures, then a ruled register of
 * work, a dense portfolio table and marginal notes.
 */
import {
  api, store, comp, esc, me, role, isAdmin, canCreateLoan, canDecide, can, canLoans,
  money, plainMoney, signedMoney, shortDate, dateTime, ago, titleCase, readinessLabel,
  badge, statusBadge, toneFor, paint, skeleton, errorNotice, wireRetry, plural,
  findingHeadline, optional, roleName, ruleTitle, actorName, showing,
} from "../core.js";

import { comparePriority } from "./portfolio.js";
import { caseAmounts, eventTitle } from "../presentation.js";

const orgName = () => store.organization?.name || "This organization";
const firstName = () => String(me().display_name || "there").split(" ")[0];

function greeting() {
  const hour = new Date().getHours();
  if (hour < 12) return "Good morning";
  if (hour < 18) return "Good afternoon";
  return "Good evening";
}

function findingsFor(dashboard, loanId) {
  return (dashboard.open_findings || []).filter((finding) => finding.loan_id === loanId);
}

const eventLine = (event) => `<li><time>${esc(ago(event.occurred_at))}</time>
  <span>${esc(eventTitle(event.event_type))}</span>
  <span class="fine">${esc(event.external_ref || actorName(event.actor_ref))}</span></li>`;

/* ── empty first-user workspace ─────────────────────────────────────────── */

function emptyInstrument() {
  const preparer = canCreateLoan();
  return `<div class="page empty empty--i">
    <header class="e-head">
      <p class="kicker">${esc(orgName())} · no closing files yet</p>
      <h1>${preparer ? "Your first file starts with the Loan Estimate." : "No closing file has reached this workspace yet."}</h1>
      <p class="lede">${preparer ? `Verdict compares the Loan Estimate a borrower was given with the Closing
        Disclosure the lender issues, computes the tolerance cure for every difference, and holds the
        file until a different person authorizes the correction.` : `A closer prepares the first file. This account cannot create one; your part begins when a proposal reaches independent approval.
        The same record, permissions and audit chain are already active.`}</p>
      <div class="e-actions">
        ${preparer ? `<a class="btn btn--primary" href="#/loans/new">Create the first loan</a>` : `<a class="btn btn--primary" href="#/approvals">Open approvals</a><a class="btn" href="#/loans">Read the portfolio</a>`}
        ${can("organization.manage") ? `<a class="btn" href="#/settings">Invite the approver</a>` : ""}
      </div>
    </header>

    <div class="e-grid">
      <section class="panel e-path">
        <p class="panel__k">The path through a file</p>
        <ol class="e-steps">
          <li><span>01</span><div><h2>Enter the terms and the Loan Estimate</h2>
            <p>Case reference, principal, note rate, monthly payment, term and closing date. Then each
              Loan Estimate fee with its section and tolerance class. This becomes the baseline.</p></div></li>
          <li><span>02</span><div><h2>Upload the Closing Disclosure</h2>
            <p>A supported JSON or PDF disclosure. The server processes it against this case; the
              interface waits for that state rather than announcing success early.</p></div></li>
          <li><span>03</span><div><h2>Reconcile and investigate</h2>
            <p>Each fee difference becomes a finding with its tolerance category and server-computed
              cure. You can request scoped evidence from a title or insurance counterparty.</p></div></li>
          <li><span>04</span><div><h2>An independent approver decides</h2>
            <p>You prepare the correction; you cannot approve it. Approval advances the case version
              and writes a receipt to the audit chain.</p></div></li>
        </ol>
      </section>

      <aside class="e-side">
        <section class="panel">
          <p class="panel__k">Have these before you start</p>
          <dl class="e-requirements">
            <div><dt>Case reference</dt><dd>A unique <span class="mono">SYN-</span> reference your team will search for.</dd></div>
            <div><dt>Loan terms</dt><dd>Principal, rate, payment, term in months, scheduled closing date.</dd></div>
            <div><dt>Loan Estimate</dt><dd>Issue date, APR, finance charge, and every fee with section and tolerance class.</dd></div>
            <div><dt>Closing Disclosure</dt><dd>The lender's issued disclosure, as JSON or PDF, for the same case reference.</dd></div>
          </dl>
        </section>
        <section class="panel e-note">
          <p class="panel__k">Who reviews discrepancies</p>
          <p>An <strong>independent approver</strong> — a separate account with decision permission.
            The server refuses a decision from the proposer, and this interface does not pretend otherwise.</p>
        </section>
        <section class="panel e-note">
          <p class="panel__k">What Verdict does not do</p>
          <p>It does not extract arbitrary documents, release funds, or certify regulatory compliance.
            This is a synthetic workspace.</p>
        </section>
      </aside>
    </div>
  </div>`;
}

function emptyLedger() {
  return `<div class="page empty empty--l">
    <header class="l-folio">
      <p>Verdict · first record</p>
      <p>${esc(new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" }))}</p>
    </header>
    <div class="l-first">
      <div class="l-first__copy">
        <p class="kicker">Instruction sheet · ${esc(orgName())}</p>
        <h1>Before a closing file exists, you need the estimate it will be judged against.</h1>
        <p class="deck">Verdict is a reconciliation and authority record for the last mile of a mortgage.
          It compares the Loan Estimate with the Closing Disclosure, separates each financial difference,
          and requires an independent human decision before the file proceeds.</p>
        ${canCreateLoan() ? `<a class="btn btn--primary" href="#/loans/new">Create the first loan</a>` : `<a class="btn btn--primary" href="#/approvals">Open approvals</a>`}
      </div>
      <aside class="l-first__stamp">
        <span class="stamp">No files</span>
        <p>Portfolio<br><strong>0</strong></p>
        <p>Held<br><strong>0</strong></p>
        <p>Ready for outside review<br><strong>0</strong></p>
        <p class="fine">An empty workspace has no zero-value performance cards. It has a first file to open.</p>
      </aside>
    </div>

    <section class="l-sheet">
      <h2>What the first file requires</h2>
      <div class="l-clauses">
        <article><span class="clause">1</span><div><h3>Terms</h3><p>Case reference beginning <span class="mono">SYN-</span>, principal, note rate,
          monthly payment, term and scheduled closing date.</p></div></article>
        <article><span class="clause">2</span><div><h3>Loan Estimate</h3><p>Issue date, APR, finance charge, and each fee with its
          section, tolerance class and provider choice. This is the baseline for every tolerance check.</p></div></article>
        <article><span class="clause">3</span><div><h3>Closing Disclosure</h3><p>A supported JSON or PDF disclosure issued for the
          same case. The server processes it; nothing is reconciled until that finishes.</p></div></article>
        <article><span class="clause">4</span><div><h3>Independent authority</h3><p>A separate approver account. The closer prepares
          the correction and cannot decide it; the record shows both identities.</p></div></article>
      </div>
      <div class="l-after">
        <h3>After submission</h3>
        <p>Reconciliation produces findings with tolerance categories and server-computed cures. Supporting
          evidence can be requested from one counterparty at a time, scoped to permitted fields. A correction
          is proposed against the current version; if the case moves first, the proposal is stale and must be
          re-read. Approval writes a hash-linked receipt. Funding happens elsewhere.</p>
        ${can("organization.manage") ? `<p class="fine">Administrators manage people and access, not closing decisions. <a href="#/settings">Invite a closer or approver</a>.</p>` : ""}
      </div>
    </section>
  </div>`;
}

/* ── administrator overview ─────────────────────────────────────────────── */

async function adminOverview() {
  const members = await api.members();
  if (!showing("overview")) return;
  const items = members.items || [];
  const active = items.filter((member) => member.active !== false);
  const byRole = active.reduce((acc, member) => { acc[member.role] = (acc[member.role] || 0) + 1; return acc; }, {});
  const approvers = byRole.approver || 0;
  const setup = (!byRole.closer || !approvers) ? adminSetup(byRole.closer || 0, approvers) : "";

  if (comp === "ledger") {
    paint(`<div class="page dash dash--l">
      <header class="l-folio"><p>Verdict · organization record</p><p>${esc(orgName())}</p></header>
      <div class="l-lead">
        <div class="l-lead__copy">
          <p class="kicker">Administrator</p>
          <h1>People and access, separate from closing decisions.</h1>
          <p class="deck">You control who enters the workspace and what they may do. You do not approve
            corrections. The server reports permissions; this page reflects them rather than granting them.</p>
          <a class="btn btn--primary" href="#/settings">Manage people &amp; access</a>
        </div>
        <aside class="l-lead__figs">
          <p><span>Active people</span><strong>${active.length}</strong></p>
          <p><span>Closers</span><strong>${byRole.closer || 0}</strong></p>
          <p><span>Approvers</span><strong>${byRole.approver || 0}</strong></p>
          <p><span>Auditors</span><strong>${byRole.auditor || 0}</strong></p>
        </aside>
      </div>
      ${setup}
      <section class="l-sheet">
        <h2>Staff register</h2>
        <table class="dt dt--l"><thead><tr><th>Member</th><th>Role</th><th>State</th><th>Subject</th></tr></thead>
        <tbody>${items.length ? items.map((member) => `<tr>
          <td data-label="Member">${esc(member.display_name || "Unnamed")}</td>
          <td data-label="Role">${esc(roleName(member.role))}</td>
          <td data-label="State">${badge(member.active === false ? "Inactive" : "Active", member.active === false ? "bad" : "ok")}</td>
          <td data-label="Subject" class="mono">${esc(member.subject || member.principal_id || "—")}</td></tr>`).join("")
          : `<tr><td colspan="4">No members returned.</td></tr>`}</tbody></table>
        <p class="fine">${approvers ? "At least one independent approver is enrolled." : "No approver is enrolled yet. A closer cannot approve their own correction; invite an approver before a file can proceed."}</p>
      </section>
    </div>`);
    return;
  }

  paint(`<div class="page dash dash--i">
    <header class="i-head">
      <div><p class="kicker">${esc(orgName())} · administrator</p>
        <h1>Who has the file?</h1>
        <p class="lede">Access, invitations and recovery. Closing decisions belong to a different person on purpose.</p></div>
      <div class="i-head__act"><a class="btn btn--primary" href="#/settings">Manage access</a></div>
    </header>
    ${setup}
    <div class="i-vitals">
      <div class="i-vital"><span>Active people</span><strong>${active.length}</strong><small>${items.length - active.length} inactive</small></div>
      <div class="i-vital"><span>Closers</span><strong>${byRole.closer || 0}</strong><small>Prepare the file</small></div>
      <div class="i-vital"><span>Approvers</span><strong>${approvers}</strong><small>Decide corrections</small></div>
      <div class="i-vital"><span>Auditors</span><strong>${byRole.auditor || 0}</strong><small>Read the record</small></div>
    </div>
    <div class="i-grid i-grid--admin">
      <section class="panel">
        <div class="panel__head"><h2>People</h2><span>${plural(active.length, "active account")}</span></div>
        <table class="dt"><thead><tr><th>Member</th><th>Role</th><th>State</th></tr></thead>
          <tbody>${items.map((member) => `<tr>
            <td data-label="Member">${esc(member.display_name || "Unnamed")}<span class="fine mono">${esc(member.subject || "")}</span></td>
            <td data-label="Role">${esc(roleName(member.role))}</td>
            <td data-label="State">${badge(member.active === false ? "Inactive" : "Active", member.active === false ? "bad" : "ok")}</td></tr>`).join("")
            || `<tr><td colspan="3">No members returned.</td></tr>`}</tbody></table>
      </section>
      <aside class="panel i-focus" aria-label="Your authority">
        <p class="panel__k">Your authority</p>
        <p class="i-focus__lead">${esc(roleName(role()))}</p>
        <p>The server grants this account ${actions().length} actions. It does not include a closing decision.
          A correction needs a separate approver identity.</p>
        <details class="tech"><summary>Server-reported actions</summary><pre>${esc(JSON.stringify(actions(), null, 2))}</pre></details>
        <p class="fine">${approvers ? "An approver is enrolled." : "Invite an approver before the first correction reaches a decision."}</p>
      </aside>
    </div>
  </div>`);
}

function adminSetup(closers, approvers) {
  const steps = [
    { done: true, label: "You are enrolled", detail: "Administrator access is active; closing decisions are not part of it." },
    { done: closers > 0, label: "Invite a closer", detail: closers ? `${plural(closers, "closer")} can prepare files.` : "They will enter terms, the estimate, and the disclosure." },
    { done: approvers > 0, label: "Invite an independent approver", detail: approvers ? "The independent decision has an owner." : "A closer cannot approve their own correction." },
    { done: false, label: "The closer opens the first file", detail: "People and access are separate from the closing record." },
  ];
  return `<section class="first-run" aria-label="First-run setup">
    <div class="first-run__head"><h2>Open the workspace.</h2><span>${closers && approvers ? "Ready" : `Setup · ${plural((closers ? 0 : 1) + (approvers ? 0 : 1), "role")} to add`}</span></div>
    <div class="first-run__steps">${steps.map((step, index) => `<div class="first-run__step${step.done ? " is-done" : ""}">
      <span>${step.done ? "✓" : String(index + 1).padStart(2, "0")}</span><div><b>${esc(step.label)}</b><small>${esc(step.detail)}</small></div></div>`).join("")}</div>
  </section>`;
}

const actions = () => me().actions || [];

/* ── the daily workspace ────────────────────────────────────────────────── */

export async function viewOverview() {
  if (!showing("overview")) return;
  paint(skeleton(5));
  try {
    if (isAdmin()) return await adminOverview();
    const [dashboard, loanPage, queue] = await Promise.all([
      api.dashboard(),
      // The server orders by ID, not urgency: a page shorter than its maximum would leave out cases at random.
      api.portfolio({ limit: 500 }),
      api.queue({ mine: true, limit: 500 }),
    ]);
    const loans = (loanPage.items || []).sort(comparePriority).slice(0, 8);
    if (!dashboard.loan_count && !loans.length) {
      paint(comp === "ledger" ? emptyLedger() : emptyInstrument());
      return;
    }

    const focus = loans.find((loan) => loan.readiness !== "COMPARISON_ONLY");
    let focusDetail = null;
    if (focus) {
      const [loan, evaluation] = await Promise.all([
        api.loan(focus.loan_id).catch(optional(null)),
        focus.latest_evaluation_id ? api.evaluation(focus.latest_evaluation_id).catch(optional(null)) : Promise.resolve(null),
      ]);
      focusDetail = { loan: loan || focus, evaluation };
    }
    const loansCut = Boolean(loanPage.has_more_loans || loanPage.next_cursor || dashboard.has_more_loans);
    const queueCut = Boolean(queue.has_more_loans || queue.next_cursor);
    const data = {
      dashboard, loans, queue: queue.items || [], focus, focusDetail,
      cure: focus,
      findings: focus ? findingsFor(dashboard, focus.loan_id) : [],
      cutNote: caseCutNote(loansCut, queueCut, (loanPage.items || []).length),
    };
    if (!showing("overview")) return;
    paint(comp === "ledger" ? ledgerOverview(data) : instrumentOverview(data));
  } catch (error) {
    if (!showing("overview")) return;
    console.error(error);
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewOverview());
  }
}

// A comparison case's closing date is a placeholder, and it is not a closing file.
const closingDate = (loan) => loan.readiness === "COMPARISON_ONLY" ? "—" : esc(shortDate(loan.closing_date));
const closingFiles = (dashboard) => (dashboard.loan_count || 0) - (dashboard.by_readiness?.COMPARISON_ONLY || 0);

function queueRows(items, { ledger = false } = {}) {
  if (!items.length) {
    return `<div class="quiet">
      <p>Nothing is assigned to you right now.</p>
      <p class="fine">Actions assigned to other roles are not shown here. Open Loans to see every case the organization holds.</p>
      <a class="linkish" href="#/loans">All loans →</a>
    </div>`;
  }
  return `<div class="rows${ledger ? " rows--ledger" : ""}">${items.map((item) => `
    <a class="row" href="#/loans/${esc(item.loan_id)}/examine">
      <span class="row__ref">${esc(item.loan_ref || "Case")}</span>
      <span class="row__what">${esc(item.headline || titleCase(item.next_action || "Review the case"))}</span>
      <span class="row__meta">${item.actionable_by_me ? badge("You", "signal") : item.waiting_on?.role ? badge(roleName(item.waiting_on.role), "mute") : ""}</span>
      <span class="row__go" aria-hidden="true">→</span>
    </a>`).join("")}</div>`;
}

function caseCutNote(loansCut, queueCut, loaded) {
  if (loansCut) return `<p class="fine">${loaded ? `Only the first ${esc(plural(loaded, "case"))} ${loaded === 1 ? "was" : "were"} read.` : "Only the first page of cases was read."} Open <a href="#/loans">Loans</a> to see all.</p>`;
  if (queueCut) return `<p class="fine">Only the first page of your queue was read. Open <a href="#/loans">Loans</a> to see all.</p>`;
  return "";
}

function instrumentOverview({ dashboard, loans, queue, focus, focusDetail, cure, findings, cutNote }) {
  const held = dashboard.held_count ?? dashboard.by_readiness?.HELD ?? 0;
  const ready = (dashboard.by_readiness?.READY_FOR_EXTERNAL_REVIEW || 0) + (dashboard.review_ready_count || 0);
  const blocking = dashboard.open_blocking_finding_count || 0;
  const mine = queue.filter((item) => item.actionable_by_me);
  const focusLoan = focusDetail?.loan || focus;
  const evaluation = focusDetail?.evaluation;
  const focusFindings = (evaluation?.findings || []).filter((f) => f.status === "FAIL").slice(0, 3);
  const allBlocking = (evaluation?.findings || []).filter((f) => f.blocking);
  const blockingFindings = allBlocking.slice(0, 2);
  const required = cure?.required_cure_minor ?? evaluation?.amounts?.trid_cure_minor;
  const credit = cure?.cure_credit_minor ?? focusLoan?.snapshot?.cure_credit_minor;
  const shortfall = cure?.cure_shortfall_minor ?? evaluation?.amounts?.trid_cure_shortfall_minor;
  const urgent = focusFindings[0];

  return `<div class="page dash dash--i">
    <header class="i-head">
      <div>
        <p class="kicker">${esc(new Date().toLocaleDateString("en-US", { weekday: "long", month: "short", day: "numeric" }))} · ${esc(orgName())}</p>
        <h1>${greeting()}, ${esc(firstName())}.</h1>
        <p class="lede">${closingFiles(dashboard) ? `${plural(closingFiles(dashboard), "closing file")} in view. ${held ? `${held} held.` : "No file is held."}` : "No closing files yet."} ${ready ? `${ready} ready for outside review.` : ""} ${dashboard.pending_approvals?.length ? `${plural(dashboard.pending_approvals.length, "correction")} waiting for an approver.` : ""}</p>
      </div>
      <div class="i-head__act">
        ${canCreateLoan() ? `<a class="btn btn--primary" href="#/loans/new">New loan</a>` : ""}
        ${canDecide() ? `<a class="btn" href="#/approvals">Approvals${dashboard.pending_approvals?.length ? ` · ${dashboard.pending_approvals.length}` : ""}</a>` : ""}
      </div>
    </header>

    <div class="i-vitals">
      <div class="i-vital${held ? " i-vital--signal" : ""}"><span>Held</span><strong>${held}</strong><small>${blocking} blocking finding${blocking === 1 ? "" : "s"}</small></div>
      <div class="i-vital"><span>Ready for outside review</span><strong>${ready}</strong><small>Files with nothing blocking</small></div>
      <div class="i-vital"><span>Cure shortfall</span><strong class="num">${esc(money(dashboard.total_cure_shortfall_minor || 0))}</strong><small>On the cases checked so far</small></div>
      <div class="i-vital"><span>Assigned to you</span><strong>${mine.length}</strong><small>${mine.length ? "Open the queue below" : "Nothing waiting"}</small></div>
    </div>

    <div class="i-grid">
      <div class="i-stack">
        <section class="panel i-queue">
          <div class="panel__head"><h2>Your move</h2><span>${plural(mine.length, "item")}</span></div>
          ${queueRows(mine.slice(0, 4))}
          <p class="fine"><a class="linkish" href="#/tasks">View your tasks →</a></p>
        </section>
        <section class="panel">
          <div class="panel__head"><h2>Recent receipts</h2><span>Server record</span></div>
          ${(dashboard.recent_events || []).length
            ? `<ul class="event-list">${(dashboard.recent_events || []).slice(0, 6).map(eventLine).join("")}</ul>`
            : `<p class="quiet">No events recorded yet.</p>`}
        </section>
      </div>

      <div class="i-stack">
      <aside class="panel i-focus" aria-label="Priority case">
        <div class="panel__head"><h2>${focusLoan?.readiness === "HELD" ? "Priority case" : "Case in focus"}</h2><span>${focusLoan ? `v${esc(focusLoan.version)}` : "—"}</span></div>
        ${focusLoan ? `
          <a class="i-focus__ref" href="#/loans/${esc(focusLoan.loan_id)}/examine">${esc(focusLoan.external_ref || "Case")}</a>
          <div class="i-focus__status">${statusBadge(focusLoan.readiness)}${focusLoan.release_allowed ? "" : `<span class="fine">Release stays outside Verdict</span>`}</div>
          <dl class="i-focus__figs">
            <div><dt>Required cure</dt><dd class="num">${esc(plainMoney(required))}</dd></div>
            <div><dt>Credit recorded</dt><dd class="num">${esc(plainMoney(credit))}</dd></div>
            <div><dt>Shortfall</dt><dd class="num${shortfall ? " num--bad" : ""}">${esc(plainMoney(shortfall))}</dd></div>
          </dl>
          ${!evaluation?.evaluation_id ? `<p class="i-focus__clear">No reconciliation exists yet. Upload the Closing Disclosure to evaluate this version.</p>` : blockingFindings.length ? `<div class="i-focus__findings">
            <p class="panel__k">What is holding it</p>
            ${blockingFindings.map((finding) => `<a href="#/loans/${esc(focusLoan.loan_id)}/examine/${esc(finding.finding_id)}" class="i-mini">
              <span class="fine">${esc(ruleTitle(finding.rule_id))}</span>
              <span>${esc(findingHeadline(finding, focusLoan))}</span>
              ${finding.amount_minor != null ? `<b class="num">${esc(signedMoney(finding.amount_minor))}</b>` : ""}</a>`).join("")}
            ${allBlocking.length > 2 ? `<p class="fine"><a class="linkish" href="#/loans/${esc(focusLoan.loan_id)}/examine">And ${plural(allBlocking.length - 2, "more reason")} →</a></p>` : ""}
          </div>` : `<p class="i-focus__clear">${esc(focusLoan.readiness === "READY_FOR_EXTERNAL_REVIEW" ? "All blocking findings are cleared. The case awaits external review, not funding." : "No blocking finding remains on this version.")}</p>`}
          <div class="i-focus__act">
            <a class="btn btn--primary" href="#/loans/${esc(focusLoan.loan_id)}/examine">${urgent ? "Examine the difference" : "Open the case"}</a>
            ${canDecide() && focusLoan.readiness === "REVIEW_READY" ? `<a class="btn" href="#/approvals">Decide</a>` : ""}
          </div>`
          : `<p class="quiet">No case in view.</p>`}
      </aside>
      <aside class="panel panel--quiet">
        <p class="panel__k">Authority</p>
        <p class="i-authority">You are a <strong>${esc(roleName(role()))}</strong>. ${canDecide() ? "You may decide proposals, but not your own." : canCreateLoan() ? "You prepare corrections; a separate approver decides them." : "This account reads the record."}</p>
        <p class="fine">Verdict does not release funds. ${esc(dashboard.integrity_note || "")}</p>
      </aside>
      </div>
    </div>

    <section class="panel i-portfolio">
      <div class="panel__head"><h2>Portfolio</h2><span><a class="linkish" href="#/loans">All loans →</a></span></div>
      ${loans.length ? `<table class="dt"><thead><tr><th>Case</th><th>Closing</th><th>Status</th><th class="num">Financial review</th><th class="num">Version</th></tr></thead>
        <tbody>${loans.map((loan) => {
          return `<tr>
            <td data-label="Case"><a href="#/loans/${esc(loan.loan_id)}/examine">${esc(loan.external_ref || loan.loan_id)}</a></td>
            <td data-label="Closing">${closingDate(loan)}</td>
            <td data-label="Status">${statusBadge(loan.readiness)}</td>
            <td data-label="Financial review" class="num">${caseAmounts(loan)}</td>
            <td data-label="Version" class="num">v${esc(loan.version)}</td></tr>`;
        }).join("")}</tbody></table>`
        : `<p class="quiet">No loans returned for this account.</p>`}
      ${cutNote}
    </section>
  </div>`;
}

function ledgerOverview({ dashboard, loans, queue, focus, focusDetail, cure, findings, cutNote }) {
  const held = dashboard.held_count ?? dashboard.by_readiness?.HELD ?? 0;
  const ready = (dashboard.by_readiness?.READY_FOR_EXTERNAL_REVIEW || 0) + (dashboard.review_ready_count || 0);
  const mine = queue.filter((item) => item.actionable_by_me);
  const focusLoan = focusDetail?.loan || focus;
  const evaluation = focusDetail?.evaluation;
  const focusFindings = (evaluation?.findings || []).filter((f) => f.status === "FAIL");
  const blockingFindings = (evaluation?.findings || []).filter((f) => f.blocking);
  const blockingLine = blockingFindings.length
    ? `${blockingFindings.slice(0, 2).map((finding) => `${findingHeadline(finding, focusLoan).replace(/[.!?]$/, "")}.`).join(" ")}${blockingFindings.length > 2 ? ` ${plural(blockingFindings.length - 2, "other blocking finding")} remain.` : ""}`
    : "";
  const required = cure?.required_cure_minor ?? evaluation?.amounts?.trid_cure_minor;
  const shortfall = cure?.cure_shortfall_minor ?? evaluation?.amounts?.trid_cure_shortfall_minor;
  const statusPhrase = focusLoan?.readiness === "HELD" ? "held"
    : focusLoan?.readiness === "READY_FOR_EXTERNAL_REVIEW" ? "ready for external review"
      : focusLoan?.readiness === "REVIEW_READY" ? "ready for independent confirmation"
        : "in preparation";

  return `<div class="page dash dash--l">
    <header class="l-folio">
      <p>Verdict · daily record</p>
      <p>${esc(new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" }))} · ${esc(orgName())}</p>
    </header>

    ${focusLoan ? `<div class="l-lead">
      <div class="l-lead__copy">
        <p class="kicker">Lead case · ${esc(focusLoan.external_ref || "")}</p>
        <h1>${esc(focusLoan.external_ref || "The case")} is ${esc(statusPhrase)}.</h1>
        <p class="deck">${!evaluation?.evaluation_id
          ? "No reconciliation exists yet. Upload the Closing Disclosure to evaluate this version."
          : blockingLine || focusFindings.length
            ? `${blockingLine || `${plural(focusFindings.length, "fee finding")} remain on version ${esc(focusLoan.version)}.`} ${shortfall ? `A shortfall of ${esc(plainMoney(shortfall))} remains against the ${esc(plainMoney(required))} fee cure.` : `The ${esc(plainMoney(required))} fee cure is covered by the recorded credit.`}`
            : `No blocking finding remains on version ${esc(focusLoan.version)}. ${esc(focusLoan.readiness === "READY_FOR_EXTERNAL_REVIEW" ? "External review is the next step; funding is outside Verdict." : "The case is still in preparation.")}`}</p>
        <div class="l-lead__act">
          <a class="btn btn--primary" href="#/loans/${esc(focusLoan.loan_id)}/examine">Open the examination</a>
          <a class="linkish" href="#/loans">Portfolio →</a>
        </div>
      </div>
      <aside class="l-lead__figs">
        <p><span>Required cure</span><strong>${esc(plainMoney(required))}</strong></p>
        <p><span>Shortfall</span><strong${shortfall ? ' class="num--bad"' : ""}>${esc(plainMoney(shortfall))}</strong></p>
        <p><span>Open fee findings</span><strong>${focusFindings.length}</strong></p>
        <p><span>Version</span><strong>v${esc(focusLoan.version)}</strong></p>
      </aside>
    </div>` : ""}

    <div class="l-columns">
      <section class="l-col l-col--wide">
        <div class="l-col__head"><h2>Work on your desk</h2><span>${plural(mine.length, "assignment")}</span></div>
        ${queueRows(mine.slice(0, 5), { ledger: true })}
        ${focusLoan && focusFindings.length ? `<div class="l-brief">
          <p class="panel__k">What the lead case shows</p>
          ${focusFindings.slice(0, 2).map((finding) => `<a class="l-brief__row" href="#/loans/${esc(focusLoan.loan_id)}/examine">
            <span class="fine">${esc(ruleTitle(finding.rule_id))}</span>
            <span>${esc(findingHeadline(finding, focusLoan))}</span>
            <b class="num">${esc(signedMoney(finding.amount_minor))}</b></a>`).join("")}
          <p class="fine">Required cure ${esc(plainMoney(required))}; ${shortfall ? `shortfall ${esc(plainMoney(shortfall))}` : "the recorded credit covers it"}. External review is not funding.</p>
        </div>` : ""}
      </section>
      <aside class="l-col l-col--narrow">
        <div class="l-col__head"><h2>Marginalia</h2><span>Portfolio state</span></div>
        <dl class="l-margin">
          <div><dt>Files in view</dt><dd>${esc(dashboard.loan_count == null ? loans.length : closingFiles(dashboard))}</dd></div>
          <div><dt>Held</dt><dd${held ? ' class="num--bad"' : ""}>${esc(held)}</dd></div>
          <div><dt>Ready for external review</dt><dd>${esc(ready)}</dd></div>
          <div><dt>Blocking findings</dt><dd>${esc(dashboard.open_blocking_finding_count || 0)}</dd></div>
          <div><dt>Cure shortfall</dt><dd>${esc(plainMoney(dashboard.total_cure_shortfall_minor || 0))}</dd></div>
        </dl>
        <div class="l-note">
          <p>${canDecide() ? "You decide corrections; you do not draft them." : canCreateLoan() ? "You prepare the correction. A different person authorizes it." : "This account reads the record and verifies it."}</p>
          <p class="fine">No funds are released here. Readiness describes the file, not settlement.</p>
        </div>
      </aside>
    </div>

    <section class="l-sheet l-sheet--portfolio">
      <div class="l-col__head"><h2>Portfolio register</h2><span><a class="linkish" href="#/loans">Open the portfolio →</a></span></div>
      ${loans.length ? `<table class="dt dt--l"><thead><tr><th>Case</th><th>Closing</th><th>Status</th><th class="num">Financial review</th><th class="num">Version</th><th></th></tr></thead>
        <tbody>${loans.map((loan) => {
          return `<tr>
            <td data-label="Case"><a href="#/loans/${esc(loan.loan_id)}/examine">${esc(loan.external_ref || loan.loan_id)}</a></td>
            <td data-label="Closing">${closingDate(loan)}</td>
            <td data-label="Status">${statusBadge(loan.readiness)}</td>
            <td data-label="Financial review" class="num">${caseAmounts(loan)}</td>
            <td data-label="Version" class="num">v${esc(loan.version)}</td>
            <td class="num"><a href="#/loans/${esc(loan.loan_id)}/examine">Examine</a></td></tr>`;
        }).join("")}</tbody></table>` : `<p class="quiet">No cases yet.</p>`}
      ${cutNote}
    </section>

    <section class="l-sheet l-sheet--events">
      <div class="l-col__head"><h2>Recent record</h2><span>Append-only</span></div>
      ${(dashboard.recent_events || []).length
        ? `<ul class="event-list event-list--ledger">${(dashboard.recent_events || []).slice(0, 7).map(eventLine).join("")}</ul>`
        : `<p class="quiet">No audit events recorded yet.</p>`}
      <p class="fine">${esc(dashboard.integrity_note || "The server verifies the chain; this page displays its result.")}</p>
    </section>
  </div>`;
}
