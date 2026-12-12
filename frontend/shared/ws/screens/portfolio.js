/* Portfolio. Same query and cursor semantics for both compositions; the
 * instrument reads as a working list, the ledger as a register.
 *
 * Pagination keeps the server's cursor and appends until it is exhausted —
 * the earlier implementation dropped its control after the second page.
 *
 * Track A: every row now carries the operational signals the server already
 * computes — blocking findings, open evidence requests, pending proposals,
 * the next workflow action and its owner, plus closing-date urgency — so a
 * closer can run the day from this list instead of re-deriving state case by
 * case. Values are shown as the server computed them; no figure is added to
 * another, so a cure and a finance-charge understatement never imply a false
 * total exposure.
 */
import {
  api, comp, esc, canCreateLoan, money, shortDate, readinessLabel,
  badge, statusBadge, paint, skeleton, errorNotice, wireRetry, plural, plainMoney,
  titleCase,
} from "../core.js";

const FILTERS = [
  ["", "All files"],
  ["HELD", "Held"],
  ["READY_FOR_EXTERNAL_REVIEW", "Ready for external review"],
  ["REVIEW_READY", "Awaiting confirmation"],
  ["INCOMPLETE", "Incomplete"],
];

const ACTION_FILTERS = [
  ["", "Any action"],
  ["action", "Needs action today"],
  ["blockers", "Blocking findings"],
  ["evidence", "Awaiting evidence"],
  ["approvals", "Pending approvals"],
  ["closing", "Closing soon"],
];

const query = { q: "", readiness: "", action: "" };

const ACTION_LABELS = {
  ENTER_LOAN_ESTIMATE: "Enter Loan Estimate",
  UPLOAD_CLOSING_DISCLOSURE: "Upload Closing Disclosure",
  RUN_EVALUATION: "Run evaluation",
  PROPOSE_READY_FOR_EXTERNAL_REVIEW: "Proceed to external review",
  SUBMIT_EVIDENCE: "Counterparty submission",
  REQUEST_EVIDENCE: "Request evidence",
  PROPOSE_CORRECTION: "Propose correction",
  DECIDE_PROPOSAL: "Decide proposal",
};

function nextActionText(action) {
  return ACTION_LABELS[action] || titleCase(String(action || "").replaceAll("_", " "));
}

function daysUntil(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  d.setHours(0, 0, 0, 0);
  return Math.round((d - today) / 86400000);
}

function urgency(days) {
  if (days == null) return null;
  if (days < 0) return { label: "Overdue", tone: "bad" };
  if (days <= 7) return { label: `Due ${days}d`, tone: "bad" };
  if (days <= 14) return { label: `Due ${days}d`, tone: "warn" };
  return null;
}

function exposureCell(loan) {
  const cure = loan.required_cure_minor;
  const under = loan.finance_charge_understatement_minor;
  const parts = [];
  if (cure) parts.push(`Cure ${plainMoney(cure)}`);
  if (under) parts.push(`Under ${plainMoney(under)}`);
  if (!parts.length) return `<span class="quiet">—</span>`;
  return `<span class="mono">${esc(parts.join(" · "))}</span>`;
}

function nextActionCell(loan) {
  const wf = loan.workflow;
  if (!wf || !wf.next_action) return `<span class="quiet">—</span>`;
  const tone = wf.actionable_by_me && wf.responsible_role === "closer" ? "signal" : "mute";
  return [
    `<span class="badge badge--${esc(tone)}">${esc(wf.responsible_role || "—")}</span>`,
    ` ${esc(nextActionText(wf.next_action))}`,
  ].join("");
}

function needsAction(loan) {
  return Boolean(
    loan.blocking_finding_count || loan.open_task_count || loan.pending_proposal_count ||
    (loan.workflow && loan.workflow.next_action && loan.workflow.actionable_by_me)
  );
}

function urgencyCell(loan) {
  const days = daysUntil(loan.closing_date);
  const u = urgency(days);
  if (!u) return `<span class="quiet">—</span>`;
  return `<span class="badge badge--${esc(u.tone)}">${esc(u.label)}</span>`;
}

export async function viewPortfolio() {
  paint(skeleton(5));
  try {
    const [page, dashboard] = await Promise.all([
      api.loans({ ...query, limit: 12 }),
      api.dashboard().catch(() => ({ required_cures: [], open_findings: [], outstanding_tasks: [], pending_approvals: [] })),
    ]);
    const cure = new Map((dashboard.required_cures || []).map((row) => [row.loan_id, row]));
    paint(shell(page, cure));
    wire();
  } catch (error) {
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewPortfolio());
  }
}

function actionSummary(items) {
  const closer = items.filter((l) => l.workflow && l.workflow.next_action && l.workflow.responsible_role === "closer" && l.workflow.actionable_by_me).length;
  const approver = items.filter((l) => l.pending_proposal_count || (l.workflow && l.workflow.next_action === "DECIDE_PROPOSAL")).length;
  const evidence = items.filter((l) => l.open_task_count).length;
  const blockers = items.filter((l) => l.blocking_finding_count).length;
  const chips = [
    { label: `${closer} action yours`, tone: closer ? "signal" : "mute" },
    { label: `${approver} awaiting decision`, tone: approver ? "warn" : "mute" },
    { label: `${evidence} awaiting evidence`, tone: evidence ? "warn" : "mute" },
    { label: `${blockers} with blockers`, tone: blockers ? "bad" : "mute" },
  ];
  return `<div class="folio__queue">${chips.map((c) => `<span class="badge badge--${esc(c.tone)}">${esc(c.label)}</span>`).join("")}</div>`;
}

function shell(page, cure) {
  const items = page.items || [];
  const total = page.total_matching ?? items.length;
  const ledger = comp === "ledger";
  const actionItems = query.action ? items.filter((loan) => {
    if (query.action === "action") return needsAction(loan);
    if (query.action === "blockers") return loan.blocking_finding_count;
    if (query.action === "evidence") return loan.open_task_count;
    if (query.action === "approvals") return loan.pending_proposal_count;
    if (query.action === "closing") return Boolean(urgency(daysUntil(loan.closing_date)));
    return true;
  }) : items;

  const filters = `<form class="filters${ledger ? " filters--ledger" : ""}" role="search" data-filters>
    <label class="filters__q"><span class="kicker">Search</span>
      <input type="search" name="q" value="${esc(query.q)}" placeholder="Case reference or loan id" aria-label="Search cases"></label>
    <label class="filters__r"><span class="kicker">Readiness</span>
      <select name="readiness" aria-label="Filter by readiness">${FILTERS.map(([value, label]) => `<option value="${esc(value)}"${query.readiness === value ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <label class="filters__a"><span class="kicker">Action</span>
      <select name="action" aria-label="Filter by required action">${ACTION_FILTERS.map(([value, label]) => `<option value="${esc(value)}"${query.action === value ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <button class="btn" type="submit">Apply</button>
  </form>`;

  const queue = ledger ? "" : actionSummary(actionItems);
  const table = `<div id="portfolio-results">${actionItems.length ? register(actionItems, cure, total, page.next_cursor) : empty(page)}</div>`;

  if (ledger) {
    return `<div class="page portfolio portfolio--l">
      <header class="l-folio"><p>Verdict · portfolio register</p><p>${esc(plural(total, "case"))} matching</p></header>
      <div class="l-portfolio-head">
        <div><p class="kicker">Portfolio</p><h1>Every closing file this organisation holds.</h1>
          <p class="deck">Readiness describes where the file stands. Cure is the fee tolerance remedy the server
            computed, not a percentage of the loan and not a funding instruction. Blockers, evidence and approvals
            are the live work on each file.</p></div>
        <div class="l-portfolio-act">${canCreateLoan() ? `<a class="btn btn--primary" href="#/loans/new">New loan</a>` : ""}</div>
      </div>
      ${filters}
      ${table}
      <p class="fine">Page size 12. Cursor pagination continues past the second page; the register does not discard its control.</p>
    </div>`;
  }

  return `<div class="page portfolio portfolio--i">
    <header class="i-head">
      <div><p class="kicker">Portfolio · ${esc(plural(total, "case"))}</p><h1>Loans</h1>
        <p class="lede">Open a case to examine the disclosure difference, its evidence and the correction.</p></div>
      <div class="i-head__act">${canCreateLoan() ? `<a class="btn btn--primary" href="#/loans/new">New loan</a>` : ""}</div>
    </header>
    ${filters}
    ${queue ? `<div class="folio__queue-bar">${queue}</div>` : ""}
    <div class="i-portfolio-summary">
      <span><b>${esc(total)}</b> matching</span>
      <span class="fine">Readiness is server-reported · cure is server-computed</span>
      <a class="linkish" href="#/overview">Back to overview</a>
    </div>
    ${table}
  </div>`;
}

function empty(page) {
  const filtered = query.q || query.readiness || query.action;
  if (filtered) {
    return `<div class="quiet quiet--box"><p>No case matches this search.</p>
      <p class="fine">Clear the filters or search a different case reference.</p>
      <button class="btn" type="button" data-clear>Clear filters</button></div>`;
  }
  return `<div class="quiet quiet--box"><p>No closing files yet.</p>
    <p class="fine">A loan starts with terms and the Loan Estimate. The Closing Disclosure is uploaded once the lender issues it.</p>
    ${canCreateLoan() ? `<a class="btn btn--primary" href="#/loans/new">Create the first loan</a>` : ""}</div>`;
}

function register(items, cure, total, nextCursor) {
  const ledger = comp === "ledger";
  return `<table class="dt${ledger ? " dt--l" : ""} dt--portfolio">
    <caption class="sr-only">Closing files, ${esc(total)} matching</caption>
    <thead><tr><th>Case</th><th>Closing</th><th>Status</th><th class="num">Blockers</th><th class="num">Evidence</th><th class="num">Approvals</th><th>Next action</th><th class="num">Exposure</th><th class="num">Version</th><th><span class="sr-only">Open</span></th></tr></thead>
    <tbody>${items.map((loan) => {
      const row = cure.get(loan.loan_id);
      const days = daysUntil(loan.closing_date);
      const urg = urgency(days);
      return `<tr>
        <td data-label="Case"><a href="#/loans/${esc(loan.loan_id)}/examine">${esc(loan.external_ref || loan.loan_id)}</a>
          ${urg ? `<br><span class="badge badge--${esc(urg.tone)}" style="font-size:8.5px">${esc(urg.label)}</span>` : ""}
          <span class="fine">${esc(loan.product_type ? loan.product_type.replace(/_/g, " ").toLowerCase() : "")}</span></td>
        <td data-label="Closing">${esc(shortDate(loan.closing_date))}</td>
        <td data-label="Status">${statusBadge(loan.readiness)}</td>
        <td data-label="Blockers" class="num">${loan.blocking_finding_count ? '<span class="badge badge--bad">' + esc(loan.blocking_finding_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Evidence" class="num">${loan.open_task_count ? '<span class="badge badge--warn">' + esc(loan.open_task_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Approvals" class="num">${loan.pending_proposal_count ? '<span class="badge badge--warn">' + esc(loan.pending_proposal_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Next action">${nextActionCell(loan)}</td>
        <td data-label="Exposure" class="num">${exposureCell(loan)}</td>
        <td data-label="Version" class="num">v${esc(loan.version)}</td>
        <td class="num"><a href="#/loans/${esc(loan.loan_id)}/examine" aria-label="Examine ${esc(loan.external_ref || "")}">→</a></td>
      </tr>`;
    }).join("")}</tbody>
  </table>
  <div class="pager">
    <span>${esc(plural(actionItems.length, "case"))} shown of ${esc(total)} matching</span>
    ${nextCursor ? `<button class="btn" type="button" data-more data-cursor="${esc(nextCursor)}">Load more cases</button>` : `<span class="fine">End of register</span>`}
  </div>`;
}

function wire() {
  const form = document.querySelector("[data-filters]");
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    query.q = form.querySelector('[name="q"]').value.trim();
    query.readiness = form.querySelector('[name="readiness"]').value;
    query.action = form.querySelector('[name="action"]').value;
    await reload();
  });
  document.querySelector("[data-clear]")?.addEventListener("click", async () => {
    query.q = ""; query.readiness = ""; query.action = "";
    await reload();
  });
  document.querySelector("[data-more]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const cursor = button.dataset.cursor;
    button.disabled = true;
    button.textContent = "Reading…";
    try {
      const page = await api.loans({ ...query, limit: 12, cursor });
      const dashboard = await api.dashboard().catch(() => ({ required_cures: [] }));
      const cure = new Map((dashboard.required_cures || []).map((row) => [row.loan_id, row]));
      const tbody = document.querySelector("#portfolio-results tbody");
      const rows = document.createElement("tbody");
      rows.innerHTML = (page.items || []).map((loan) => {
        const row = cure.get(loan.loan_id);
        return `<tr>
          <td data-label="Case"><a href="#/loans/${esc(loan.loan_id)}/examine">${esc(loan.external_ref || loan.loan_id)}</a></td>
          <td data-label="Closing">${esc(shortDate(loan.closing_date))}</td>
          <td data-label="Status">${statusBadge(loan.readiness)}</td>
          <td data-label="Blockers" class="num">${loan.blocking_finding_count ? '<span class="badge badge--bad">' + esc(loan.blocking_finding_count) + '</span>' : '<span class="quiet">—</span>'}</td>
          <td data-label="Evidence" class="num">${loan.open_task_count ? '<span class="badge badge--warn">' + esc(loan.open_task_count) + '</span>' : '<span class="quiet">—</span>'}</td>
          <td data-label="Approvals" class="num">${loan.pending_proposal_count ? '<span class="badge badge--warn">' + esc(loan.pending_proposal_count) + '</span>' : '<span class="quiet">—</span>'}</td>
          <td data-label="Next action">${nextActionCell(loan)}</td>
          <td data-label="Exposure" class="num">${exposureCell(loan)}</td>
          <td data-label="Version" class="num">v${esc(loan.version)}</td>
          <td class="num"><a href="#/loans/${esc(loan.loan_id)}/examine" aria-label="Examine ${esc(loan.external_ref || "")}">→</a></td>
        </tr>`;
      }).join("");
      [...rows.children].forEach((tr) => tbody.appendChild(tr));
      const pager = button.closest(".pager");
      if (page.next_cursor) {
        button.dataset.cursor = page.next_cursor;
        button.disabled = false;
        button.textContent = "Load more cases";
        pager.querySelector("span").textContent = `${tbody.children.length} cases shown of ${page.total_matching ?? ""} matching`;
      } else {
        button.replaceWith(Object.assign(document.createElement("span"), { className: "fine", textContent: "End of register" }));
      }
    } catch (error) {
      button.disabled = false;
      button.textContent = "Load more cases";
      button.insertAdjacentHTML("afterend", errorNotice(error));
    }
  });
}

async function reload() {
  const results = document.querySelector("#portfolio-results");
  if (results) results.innerHTML = skeleton(4);
  try {
    const page = await api.loans({ ...query, limit: 12 });
    const dashboard = await api.dashboard().catch(() => ({ required_cures: [] }));
    const cure = new Map((dashboard.required_cures || []).map((row) => [row.loan_id, row]));
    const total = page.total_matching ?? (page.items || []).length;
    if (results) results.innerHTML = (page.items || []).length
      ? register(page.items, cure, total, page.next_cursor)
      : empty(page);
    wire();
  } catch (error) {
    if (results) results.innerHTML = errorNotice(error, { retry: "Try again" });
    wireRetry(reload);
  }
}
