import {
  api, comp, esc, canCreateLoan, canDecide, shortDate,
  badge, statusBadge, paint, skeleton, errorNotice, wireRetry, plural,
  titleCase, showing, announce, working, bookmark, view, focusHeading,
} from "../core.js";

import { actionLabel, caseAmounts } from "../presentation.js";

const FILTERS = [
  ["", "All files"],
  ["HELD", "Held"],
  ["EVALUATING", "In review"],
  ["READY_FOR_EXTERNAL_REVIEW", "Ready for external review"],
  ["REVIEW_READY", "Ready for confirmation"],
  ["COLLECTING", "Collecting documents"],
  ["COMPARISON_ONLY", "Comparison only"],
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

function nextActionCell(loan) {
  if (loan.readiness === "COMPARISON_ONLY") return `<a href="#/verify/${esc(loan.loan_id)}">Open comparison</a>`;
  const wf = loan.workflow || {};
  if (wf.awaiting?.length) return wf.awaiting.map(t => t.kind === "INSURANCE_BINDER" ? "Waiting on insurer" : "Waiting on title agent").join(" · ");
  const action = wf.next_action_for_role || wf.next_action;
  if (wf.actionable_by_me && ["PROPOSE_CORRECTION", "UPLOAD_CLOSING_DISCLOSURE"].includes(action)) return badge("You", "signal");
  if (!action) return loan.readiness === "READY_FOR_EXTERNAL_REVIEW" ? "Review complete" : "Review case";
  const owner = wf.actionable_by_me ? "You" : titleCase(wf.responsible_role || "");
  return `${owner ? badge(owner, wf.actionable_by_me ? "signal" : "mute") : ""} ${esc(actionLabel(action, titleCase(action)))}`;
}

function needsAction(loan) {
  return Boolean(
    loan.unreviewed_claims || stale(loan) || loan.review_error || loan.blocking_finding_count || loan.open_task_count || loan.pending_proposal_count ||
    (loan.workflow && loan.workflow.next_action && loan.workflow.actionable_by_me)
  );
}

const stale = loan => loan.review_version != null && loan.review_version !== loan.version;
const financial = loan => loan.cure_shortfall_minor > 0 || loan.finance_charge_understatement_minor > 0;
function priority(loan) {
  if (loan.readiness === "COMPARISON_ONLY") return 5; // never ahead of a closing file
  const mine = loan.workflow?.actionable_by_me;
  if (financial(loan) || loan.blocking_finding_count) return mine ? 0 : 1;
  if (mine) return 2;
  return needsAction(loan) ? 3 : 4;
}

export function comparePriority(a, b) {
  return priority(a) - priority(b)
    || (b.cure_shortfall_minor || 0) - (a.cure_shortfall_minor || 0)
    || (b.finance_charge_understatement_minor || 0) - (a.finance_charge_understatement_minor || 0)
    || (b.blocking_finding_count || 0) - (a.blocking_finding_count || 0)
    || String(a.closing_date || "").localeCompare(b.closing_date || "");
}

function work(loan) {
  const link = (tab, label) => `<a href="#/loans/${esc(loan.loan_id)}/${tab}">${esc(label)}</a>`;
  const links = [];
  if (loan.pending_proposal_count) links.push(canDecide() ? `<a href="#/approvals/${esc(loan.loan_id)}">Decide proposal</a>` : link("correction","Awaiting approver"));
  if (loan.open_task_count) links.push(link("requests", (loan.workflow?.awaiting || []).map(t => titleCase(t.kind.replaceAll("_"," "))).join(", ") || "Evidence requests"));
  if (loan.review_error) links.push(link("agent","Report integrity error"));
  else if (stale(loan)) links.push(link("agent", `Historical review · v${loan.review_version}`));
  else if (loan.unreviewed_claims) links.push(link("agent", plural(loan.unreviewed_claims, "unreviewed claim")));
  if (loan.workflow?.actionable_by_me && loan.workflow.next_action === "PROPOSE_CORRECTION") links.push(link("correction", "Prepare correction"));
  else if (loan.workflow?.actionable_by_me && loan.workflow.next_action === "UPLOAD_CLOSING_DISCLOSURE") links.push(link("documents", "Upload Closing Disclosure"));
  return links.join(" · ");
}

function announceCount() {
  const count = showing("loans") && document.querySelector("#portfolio-results .pager span");
  if (count) announce(count.textContent);
}

/* A redraw asked for from this screen: afterwards the focus goes back to the control that asked. */
async function redraw() {
  const active = document.activeElement;
  const back = view()?.contains(active) ? bookmark(active) : null;
  const open = document.querySelector(".folio-filters")?.open;
  await viewPortfolio(open);
  announceCount();
  if (!showing("loans") || document.activeElement !== document.body) return;
  const target = back?.() || document.querySelector('[data-filters] [type="submit"]');
  if (!target) return focusHeading();
  // On a phone the filters are folded away after a redraw.
  (target.checkVisibility?.() === false ? document.querySelector(".folio-filters summary") : target)?.focus();
}

export async function viewPortfolio(filtersOpen) {
  if (!showing("loans")) return;
  paint(skeleton(5));
  const params = {limit:100};
  if (query.q) params.q = query.q;
  if (query.readiness) params.readiness = query.readiness;
  try {
    const page = await api.portfolio(params);
    if (!showing("loans")) return;
    function render() {
      paint(shell(page));
      const folded = document.querySelector(".folio-filters");
      if (folded && filtersOpen) folded.open = true;
      const form = document.querySelector("[data-filters]");
      form.onsubmit = event => {
        event.preventDefault();
        Object.assign(query, Object.fromEntries(new FormData(form)));
        query.q = query.q.trim();
        redraw();
      };
      document.querySelectorAll("[data-clear]").forEach(button => button.addEventListener("click", () => {
        Object.assign(query, {q:"", readiness:"", action:"", sort:"priority"});
        redraw();
      }));
      document.querySelector("[data-more]")?.addEventListener("click", async event => {
        const button = event.currentTarget;
        const release = working(button);
        if (!release) return;
        try {
          const next = await api.portfolio({...params, cursor:page.next_cursor});
          if (!button.isConnected) return;
          page.items.push(...next.items);
          page.next_cursor = next.next_cursor;
          const held = document.activeElement === button;
          const typed = {};
          for (const name of ["q", "readiness", "action", "sort"]) {
            const field = document.querySelector(`[data-filters] [name="${name}"]`);
            if (field) typed[name] = field.value;
          }
          render();
          for (const [name, value] of Object.entries(typed)) {
            const field = document.querySelector(`[data-filters] [name="${name}"]`);
            if (field) field.value = value;
          }
          announceCount();
          // The button is drawn again, or gone with the last page: then the first newly loaded case.
          if (held) (document.querySelector("[data-more]")
            || document.querySelector(`#portfolio-results a[href="#/loans/${next.items[0]?.loan_id}/examine"]`)
            || document.querySelector('#portfolio-results a[href*="/examine"]')
            || document.querySelector("#portfolio-results a, #portfolio-results button"))?.focus();
        } catch (error) {
          release();
          button.insertAdjacentHTML("afterend", errorNotice(error));
        }
      });
    }
    render();
  } catch (error) {
    if (!showing("loans")) return;
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(redraw);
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
    if (query.action === "closing") return loan.readiness !== "COMPARISON_ONLY" && Boolean(urgency(daysUntil(loan.closing_date)));
    return true;
  }) : [...items];
  const total = actionItems.length;
  actionItems.sort((a,b) => (query.sort === "priority" ? comparePriority(a,b)
    : query.sort === "shortfall" ? (b.cure_shortfall_minor || 0)-(a.cure_shortfall_minor || 0) : 0)
    || String(a.closing_date || "").localeCompare(b.closing_date || ""));

  const filters = `<form class="filters${ledger ? " filters--ledger" : ""}" role="search" data-filters>
    <label class="filters__q"><span class="kicker">Search</span>
      <input type="search" name="q" value="${esc(query.q)}" placeholder="Case reference or loan id" aria-label="Search cases"></label>
    <label class="filters__r"><span class="kicker">Readiness</span>
      <select name="readiness" aria-label="Filter by readiness">${FILTERS.map(([value, label]) => `<option value="${esc(value)}"${query.readiness === value ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <label class="filters__a"><span class="kicker">Action</span>
      <select name="action" aria-label="Filter by required action">${ACTION_FILTERS.map(([value, label]) => `<option value="${esc(value)}"${query.action === value ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <label><span class="kicker">Order</span><select name="sort">${[["priority","Blockers first"],["date","Closing date"],["shortfall","Largest shortfall"]].map(([k,v]) => `<option value="${k}"${query.sort === k ? " selected" : ""}>${v}</option>`).join("")}</select></label>
    <button class="btn" type="submit">Apply</button>
    ${query.q || query.readiness || query.action || query.sort !== "priority" ? '<button type="button" class="linkish" data-clear>Reset</button>' : ""}
  </form>`;

  // The action filter, the order and these counts see only what has been loaded.
  const scope = page.next_cursor ? ` in the first ${items.length} loaded` : "";
  const queue = ledger ? "" : actionSummary(actionItems) + (scope ? `<p class="fine">Counted${scope}.</p>` : "");
  const filtered = query.q || query.readiness || query.action || query.sort !== "priority";
  const table = `<div id="portfolio-results">${actionItems.length ? register(actionItems, total) : empty(page)}
    <div class="pager"><span>${total} matching in ${scope ? "the first " : ""}${items.length} loaded</span>${page.next_cursor ? '<button type="button" class="btn" data-more>Load more cases</button>' : ""}</div></div>`;

  if (ledger) {
    return `<div class="page portfolio portfolio--l">
      <header class="l-folio"><p>Verdict · portfolio register</p><p>${esc(plural(total, "case"))} matching${scope}</p></header>
      <div class="l-portfolio-head">
        <div><p class="kicker">Portfolio</p><h1>Every closing file this organization holds.</h1>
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
      <div><p class="kicker">Portfolio · ${esc(plural(total, "case"))}${scope}</p><h1>Loans</h1>
        <p class="lede">Open a case to examine the disclosure difference, its evidence and the correction.</p></div>
      <div class="i-head__act">${canCreateLoan() ? `<a class="btn btn--primary" href="#/loans/new">New loan</a>` : ""}</div>
    </header>
    <details class="folio-filters"${matchMedia("(min-width: 1031px)").matches ? " open" : ""}>
      <summary>Search and filters <span>${filtered ? "Filters applied" : "Blockers first"}${scope}</span></summary>
      ${filters}
    </details>
    ${queue ? `<div class="folio__queue-bar">${queue}</div>` : ""}
    <div class="i-portfolio-summary">
      <span><b>${esc(total)}</b> matching${scope}</span>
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
    <thead><tr><th>Case</th><th>Closing</th><th>Status</th><th class="num">Blockers</th><th class="num">Evidence</th><th class="num">Approvals</th><th>Next action</th><th class="num">Financial review</th><th class="num">Version</th><th><span class="sr-only">Open</span></th></tr></thead>
    <tbody>${items.map((loan) => {

      // Its closing date is a placeholder, so it is neither shown nor counted down to.
      const days = loan.readiness === "COMPARISON_ONLY" ? null : daysUntil(loan.closing_date);
      const urg = urgency(days);
      return `<tr>
        <td data-label="Case"><a href="#/loans/${esc(loan.loan_id)}/examine">${esc(loan.external_ref || loan.loan_id)}</a>
          ${urg ? `<br><span class="badge badge--${esc(urg.tone)}" >${esc(urg.label)}</span>` : ""}
          <span class="fine folio-product">${esc(loan.readiness === "COMPARISON_ONLY" ? "document comparison" : loan.product_type ? loan.product_type.replace(/_/g, " ").toLowerCase() : "")}</span></td>
        <td data-label="Closing">${days == null ? '<span class="quiet">—</span>' : esc(shortDate(loan.closing_date))}</td>
        <td data-label="Status">${statusBadge(loan.readiness)}</td>
        <td data-label="Blockers" class="num${loan.blocking_finding_count ? "" : " no-work"}">${loan.blocking_finding_count ? '<span class="badge badge--bad">' + esc(loan.blocking_finding_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Evidence" class="num${loan.open_task_count ? "" : " no-work"}">${loan.open_task_count ? '<span class="badge badge--warn">' + esc(loan.open_task_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Approvals" class="num${loan.pending_proposal_count ? "" : " no-work"}">${loan.pending_proposal_count ? '<span class="badge badge--warn">' + esc(loan.pending_proposal_count) + '</span>' : '<span class="quiet">—</span>'}</td>
        <td data-label="Next action"><div>${nextActionCell(loan)} <span class="work-links">${work(loan)}</span></div></td>
        <td data-label="Financial review" class="num">${caseAmounts(loan)}</td>
        <td data-label="Version" class="num">v${esc(loan.version)}</td>
        <td class="num"><a href="#/loans/${esc(loan.loan_id)}/examine" aria-label="Examine ${esc(loan.external_ref || "")}">→</a></td>
      </tr>`;
    }).join("")}</tbody>
  </table>`;
}
