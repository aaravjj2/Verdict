import {
  api, comp, esc, canCreateLoan, canDecide, shortDate, readinessLabel,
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
  ["action", "Needs attention"],
  ["blockers", "Blocking findings"],
  ["evidence", "Awaiting evidence"],
  ["approvals", "Pending approvals"],
  ["financial", "Financial discrepancies"],
  ["review", "Unreviewed claims"],
  ["stale", "Reassess investigation"],
  ["closing", "Closing soon"],
];

const query = { q: "", readiness: "", action: "", sort: "priority" };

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
  const d = new Date(iso + "T00:00:00");
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  d.setHours(0, 0, 0, 0);
  return Math.round((d - today) / 86400000);
}

function urgency(days) {
  if (days == null) return null;
  if (days < 0) return { label: "Date passed", tone: "bad" };
  if (days <= 7) return { label: `Due ${days}d`, tone: "bad" };
  if (days <= 14) return { label: `Due ${days}d`, tone: "warn" };
  return null;
}

function exposureCell(loan) {
  const cure = loan.cure_shortfall_minor;
  const under = loan.finance_charge_understatement_minor;
  const parts = [];
  if (cure) parts.push(`Shortfall ${plainMoney(cure)}`);
  if (under) parts.push(`Understated ${plainMoney(under)}`);
  if (!parts.length) return `<span class="quiet">—</span>`;
  return parts.map(part => `<span class="mono">${esc(part)}</span>`).join("<br>");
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
    loan.unreviewed_claims || stale(loan) || loan.review_error || loan.blocking_finding_count || loan.open_task_count || loan.pending_proposal_count ||
    (loan.workflow && loan.workflow.next_action && loan.workflow.actionable_by_me)
  );
}

const stale = loan => loan.review_version != null && loan.review_version !== loan.version;
const financial = loan => loan.cure_shortfall_minor > 0 || loan.finance_charge_understatement_minor > 0;
const priority = l => l.workflow?.actionable_by_me ? 0 : financial(l) ? 1 : needsAction(l) ? 2 : 3;

function work(loan) {
  const link = (tab, label) => `<a href="#/loans/${esc(loan.loan_id)}/${tab}">${esc(label)}</a>`;
  const links = [];
  if (loan.pending_proposal_count) links.push(canDecide() ? `<a href="#/approvals/${esc(loan.loan_id)}">Decide proposal</a>` : link("correction","Awaiting approver"));
  if (loan.open_task_count) links.push(link("requests", (loan.workflow?.awaiting || []).map(t => titleCase(t.kind.replaceAll("_"," "))).join(", ") || "Evidence requests"));
  if (loan.review_error) links.push(link("agent","Report integrity error"));
  else if (stale(loan)) links.push(link("agent", `Reassess v${loan.review_version} review`));
  else if (loan.unreviewed_claims) links.push(link("agent", plural(loan.unreviewed_claims, "unreviewed claim")));
  if (financial(loan) && !loan.pending_proposal_count) links.push(link("correction/scenario","Explore correction"));
  return links.join(" · ");
}

export async function viewPortfolio() {
  paint(skeleton(5));
  const params = {limit:100};
  if (query.q) params.q = query.q;
  if (query.readiness) params.readiness = query.readiness;
  try {
    const page = await api.portfolio(params);
    function render() {
      paint(shell(page));
      const form = document.querySelector("[data-filters]");
      form.onsubmit = event => {
        event.preventDefault();
        Object.assign(query, Object.fromEntries(new FormData(form)));
        query.q = query.q.trim();
        viewPortfolio();
      };
      document.querySelector("[data-clear]")?.addEventListener("click", () => {
        Object.assign(query, {q:"", readiness:"", action:"", sort:"priority"});
        viewPortfolio();
      });
      document.querySelector("[data-more]")?.addEventListener("click", async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          const next = await api.portfolio({...params, cursor:page.next_cursor});
          if (!button.isConnected) return;
          page.items.push(...next.items);
          page.next_cursor = next.next_cursor;
          render();
        } catch (error) {
          button.disabled = false;
          button.insertAdjacentHTML("afterend", errorNotice(error));
        }
      });
    }
    render();
  } catch (error) {
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(viewPortfolio);
  }
}

function actionSummary(items) {
  const closer = items.filter((l) => l.workflow && l.workflow.next_action && l.workflow.actionable_by_me).length;
  const approver = items.filter((l) => l.pending_proposal_count || (l.workflow && l.workflow.next_action === "DECIDE_PROPOSAL")).length;
  const evidence = items.filter((l) => l.open_task_count).length;
  const blockers = items.filter((l) => l.blocking_finding_count).length;
  const chips = [
    { label: `${closer} assigned to you`, tone: closer ? "signal" : "mute" },
    { label: `${approver} awaiting decision`, tone: approver ? "warn" : "mute" },
    { label: `${evidence} awaiting evidence`, tone: evidence ? "warn" : "mute" },
    { label: `${blockers} with blockers`, tone: blockers ? "bad" : "mute" },
  ];
  return `<div class="folio__queue">${chips.map((c) => `<span class="badge badge--${esc(c.tone)}">${esc(c.label)}</span>`).join("")}</div>`;
}

function shell(page) {
  const items = page.items || [];

  const ledger = comp === "ledger";
  const actionItems = query.action ? items.filter((loan) => {
    if (query.action === "action") return needsAction(loan);
    if (query.action === "blockers") return loan.blocking_finding_count;
    if (query.action === "evidence") return loan.open_task_count;
    if (query.action === "approvals") return loan.pending_proposal_count;
    if (query.action === "financial") return financial(loan);
    if (query.action === "review") return !stale(loan) && loan.unreviewed_claims;
    if (query.action === "stale") return stale(loan);
    if (query.action === "closing") return Boolean(urgency(daysUntil(loan.closing_date)));
    return true;
  }) : [...items];
  const total = actionItems.length;
  actionItems.sort((a,b) => (query.sort === "priority" ? priority(a)-priority(b)
    : query.sort === "shortfall" ? (b.cure_shortfall_minor || 0)-(a.cure_shortfall_minor || 0) : 0)
    || a.closing_date.localeCompare(b.closing_date));

  const filters = `<form class="filters${ledger ? " filters--ledger" : ""}" role="search" data-filters>
    <label class="filters__q"><span class="kicker">Search</span>
      <input type="search" name="q" value="${esc(query.q)}" placeholder="Case reference or loan id" aria-label="Search cases"></label>
    <label class="filters__r"><span class="kicker">Readiness</span>
      <select name="readiness" aria-label="Filter by readiness">${FILTERS.map(([value, label]) => `<option value="${esc(value)}"${query.readiness === value ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <label class="filters__a"><span class="kicker">Action</span>
      <select name="action" aria-label="Filter by required action">${ACTION_FILTERS.map(([value, label]) => `<option value="${esc(value)}"${query.action === value ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <label><span class="kicker">Order</span><select name="sort">${[["priority","My work first"],["date","Closing date"],["shortfall","Largest shortfall"]].map(([k,v]) => `<option value="${k}"${query.sort === k ? " selected" : ""}>${v}</option>`).join("")}</select></label>
    <button class="btn" type="submit">Apply</button>
  </form>`;

  const queue = ledger ? "" : actionSummary(actionItems);
  const table = `<div id="portfolio-results">${actionItems.length ? register(actionItems, total) : empty(page)}
    <div class="pager"><span>${total} matching in ${items.length} loaded</span>${page.next_cursor ? '<button type="button" class="btn" data-more>Load more cases</button>' : ""}</div></div>`;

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
    return `<div class="quiet quiet--box"><p>No matching case in the loaded records.</p>
      <p class="fine">Clear the filters or search a different case reference.</p>
      <button class="btn" type="button" data-clear>Clear filters</button></div>`;
  }
  return `<div class="quiet quiet--box"><p>No closing files yet.</p>
    <p class="fine">A loan starts with terms and the Loan Estimate. The Closing Disclosure is uploaded once the lender issues it.</p>
    ${canCreateLoan() ? `<a class="btn btn--primary" href="#/loans/new">Create the first loan</a>` : ""}</div>`;
}

function register(items, total) {
  const ledger = comp === "ledger";
  return `<table class="dt${ledger ? " dt--l" : ""} dt--portfolio">
    <caption class="sr-only">Closing files, ${esc(total)} matching</caption>
    <thead><tr><th>Case</th><th>Closing</th><th>Status</th><th class="num">Blockers</th><th class="num">Evidence</th><th class="num">Approvals</th><th>Next action</th><th class="num">Differences</th><th class="num">Version</th><th><span class="sr-only">Open</span></th></tr></thead>
    <tbody>${items.map((loan) => {

      const days = daysUntil(loan.closing_date);
      const urg = urgency(days);
      return `<tr>
        <td data-label="Case"><a href="#/loans/${esc(loan.loan_id)}/examine">${esc(loan.external_ref || loan.loan_id)}</a>
          ${urg ? `<br><span class="badge badge--${esc(urg.tone)}" >${esc(urg.label)}</span>` : ""}
          <span class="fine">${esc(loan.product_type ? loan.product_type.replace(/_/g, " ").toLowerCase() : "")}</span></td>
        <td data-label="Closing">${esc(shortDate(loan.closing_date))}</td>
        <td data-label="Status">${statusBadge(loan.readiness)}</td>
        <td data-label="Blockers" class="num">${loan.blocking_finding_count ? '<span class="badge badge--bad">' + esc(loan.blocking_finding_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Evidence" class="num">${loan.open_task_count ? '<span class="badge badge--warn">' + esc(loan.open_task_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Approvals" class="num">${loan.pending_proposal_count ? '<span class="badge badge--warn">' + esc(loan.pending_proposal_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Next action"><div>${nextActionCell(loan)}<div class="work-links">${work(loan)}</div></div></td>
        <td data-label="Differences" class="num"><div>${exposureCell(loan)}</div></td>
        <td data-label="Version" class="num">v${esc(loan.version)}</td>
        <td class="num"><a href="#/loans/${esc(loan.loan_id)}/examine" aria-label="Examine ${esc(loan.external_ref || "")}">→</a></td>
      </tr>`;
    }).join("")}</tbody>
  </table>`;
}
