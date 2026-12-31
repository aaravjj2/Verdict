/* Audit and decision history. Read-only: search authorized cases, inspect a
 * case's chain, verify it with the server, read decisions and evidence. */
import {
  api, comp, esc, can, loanBundle, optional, money, plainMoney, shortDate, dateTime, titleCase,
  badge, toneFor, paint, skeleton, errorNotice, wireRetry, notice, plural, statusBadge, loading, busy, actorName, showing,
} from "../core.js";
import { taskName, eventTitle } from "../presentation.js";

const state = { q: "", selected: null };

export async function viewActivity(chose = false) {
  if (!showing("activity")) return;
  paint(skeleton(5));
  try {
    const [loansPage, dashboard] = await Promise.all([
      api.portfolio({ q: state.q, limit: 500 }).catch(optional({ items: [] })),
      api.dashboard().catch(optional({ recent_events: [] })),
    ]);
    const loans = loansPage.items || [];
    state.more = Boolean(loansPage.next_cursor);
    if (state.selected && !loans.some((loan) => loan.loan_id === state.selected)) state.selected = null;
    let detail = null;
    if (state.selected) detail = await loanBundle(state.selected).catch(optional(null));
    if (!showing("activity")) return;
    paint(comp === "ledger" ? ledger(loans, dashboard, detail) : instrument(loans, dashboard, detail));
    wire();
    if (chose) showRecord();
  } catch (error) {
    if (!showing("activity")) return;
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewActivity());
  }
}

/* Focus the chosen case's record. Scroll to it only where it is stacked with the list, not beside it. */
function showRecord() {
  const heading = document.querySelector(".record__head h2");
  if (!heading) return;
  heading.tabIndex = -1;
  heading.focus({ preventScroll: true });
  const record = document.querySelector(".record").getBoundingClientRect();
  const list = document.querySelector(".audit-list").getBoundingClientRect();
  if (record.left >= list.right) return;
  heading.scrollIntoView({ block: "start", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
}

function searchBar(ledger = false) {
  return `<form class="filters${ledger ? " filters--ledger" : ""}" role="search" data-search>
    <label class="filters__q"><span class="kicker">Search authorized cases</span>
      <input type="search" name="q" value="${esc(state.q)}" placeholder="Case reference" aria-label="Search cases"></label>
    <button class="btn" type="submit">Search</button>
    ${state.q ? `<button class="btn btn--quiet" type="button" data-clear>Clear</button>` : ""}
  </form>`;
}

function caseList(loans, ledger = false) {
  if (!loans.length) return `<p class="quiet">No case matches this search.</p>`;
  return `<div class="audit-list${ledger ? " audit-list--l" : ""}" role="group" aria-label="Cases">
    ${loans.map((loan) => `<button type="button" class="audit-item${loan.loan_id === state.selected ? " is-selected" : ""}" data-case="${esc(loan.loan_id)}" aria-pressed="${loan.loan_id === state.selected}">
      <span class="audit-item__ref">${esc(loan.external_ref || "Case")}</span>
      <span class="audit-item__meta">v${esc(loan.version)}${loan.readiness === "COMPARISON_ONLY" ? "" : ` · ${esc(shortDate(loan.closing_date))}`}</span>
      <span class="audit-item__state">${statusBadge(loan.readiness)}</span>
    </button>`).join("")}
  </div>`;
}

function instrument(loans, dashboard, detail) {
  return `<div class="page audit audit--i">
    <header class="i-head">
      <div><p class="kicker">Audit · read-only</p><h1>Activity</h1>
        <p class="lede">Search an authorized case, read its decision history, inspect evidence and ask the server to verify the chain.</p></div>
    </header>
    ${searchBar()}
    <div class="audit-grid">
      <aside class="panel audit-index">
        <div class="panel__head"><h2>Cases</h2><span>${state.more ? "First " : ""}${esc(plural(loans.length, "result"))}</span></div>
        ${caseList(loans)}
        <p class="fine">You see only the cases the server authorizes for this account.${state.more ? " Search by reference to find the others." : ""}</p>
      </aside>
      <div class="audit-record">${detail ? record(detail) : overviewRecord(dashboard, loans)}</div>
    </div>
  </div>`;
}

function ledger(loans, dashboard, detail) {
  return `<div class="page audit audit--l">
    <header class="l-folio"><p>Verdict · record</p><p>Read-only audit</p></header>
    <div class="l-lead l-lead--compact">
      <div class="l-lead__copy"><p class="kicker">Audit</p><h1>The record is the product.</h1>
        <p class="deck">Every decision, submission and correction leaves a receipt. The server verifies the hash-linked
          chain; this page reports what it returns and never certifies it on its own.</p></div>
      <aside class="l-lead__figs"><p><span>Cases authorized</span><strong>${esc(loans.length)}${state.more ? "+" : ""}</strong></p>
        <p><span>Your access</span><strong class="num--sm">Read only</strong></p></aside>
    </div>
    ${searchBar(true)}
    ${detail ? record(detail, true) : `<section class="l-sheet">${overviewRecord(dashboard, loans, true)}</section>`}
    <section class="l-sheet"><div class="l-col__head"><h2>Case index</h2><span>Select to read</span></div>${caseList(loans, true)}</section>
  </div>`;
}

function overviewRecord(dashboard, loans, ledger = false) {
  const refs = new Map(loans.map((loan) => [loan.loan_id, loan.external_ref]));
  const events = dashboard.recent_events || [];
  return `<${ledger ? "div" : "section"} class="panel audit-empty">
    <p class="panel__k">Organization record</p>
    <h2>Recent events</h2>
    <p class="quiet">Newest first, across the cases you may see. Choose a case to read its full history.</p>
    ${events.length ? `<ul class="event-list">${events.slice(0, 12).map((event) => `<li>
      <time>${esc(dateTime(event.occurred_at))}</time>
      <span>${esc(eventTitle(event.event_type))}</span>
      <span class="fine">${esc([refs.get(event.loan_id), actorName(event.actor_ref, "Server")].filter(Boolean).join(" · "))}</span></li>`).join("")}</ul>`
      : `<p class="quiet">No events are visible to this account.</p>`}
  </${ledger ? "div" : "section"}>`;
}

function record({ loan, evaluation, findings, tasks, proposals, audit, actorNames }, ledger = false) {
  const events = [...audit].sort((a, b) => Number(b.seq) - Number(a.seq));
  const decisions = proposals.filter((proposal) => ["APPROVED", "REJECTED"].includes(proposal.status));
  return `<article class="record${ledger ? " record--l" : ""}">
    <header class="record__head">
      <div><p class="kicker">Case record</p><h2>${esc(loan.external_ref || "Case")}</h2>
        <p class="fine">${loan.readiness === "COMPARISON_ONLY" ? "Document comparison" : `${esc(titleCase(loan.product_type || ""))} · closing ${esc(shortDate(loan.closing_date))}`} · version ${esc(loan.version)}</p></div>
      <div class="record__state">${statusBadge(loan.readiness)}
        <button class="btn" type="button" data-verify="${esc(loan.loan_id)}">Verify chain</button></div>
    </header>
    <div id="verify-output" role="status" aria-live="polite"></div>

    ${loan.readiness === "COMPARISON_ONLY" ? "" : `<div class="record__grid">
      <section>
        <p class="panel__k">Decision history</p>
        ${decisions.length ? decisions.map((proposal) => `<div class="decision">
          <p><strong>${esc(titleCase(proposal.status))}</strong> · ${esc(titleCase(proposal.action_type))} · v${esc(proposal.expected_version)}</p>
          <p class="fine">${esc(proposal.status_reason || "no reason code")} · ${esc(actorName(proposal.intent?.proposed_by, "proposer not reported", actorNames))}</p>
          <p class="fine">${esc(proposal.intent?.reason || "")}</p>
        </div>`).join("") : `<p class="quiet">No decision recorded on this case.</p>`}
      </section>
      <section>
        <p class="panel__k">Financial state</p>
        <dl class="corr__figs">
          <div><dt>Required cure</dt><dd class="num">${esc(plainMoney(evaluation?.amounts?.trid_cure_minor))}</dd></div>
          <div><dt>Shortfall</dt><dd class="num">${esc(plainMoney(evaluation?.amounts?.trid_cure_shortfall_minor))}</dd></div>
          <div><dt>Finance-charge understatement</dt><dd class="num">${esc(plainMoney(evaluation?.amounts?.finance_charge_understatement_minor))}</dd></div>
          <div><dt>APR disclosed / computed</dt><dd class="num num--sm">${evaluation?.apr?.original_pct ? `${esc(evaluation.apr.original_pct)}% / ${esc(evaluation.apr.computed_pct || "—")}%` : "—"}</dd></div>
        </dl>
      </section>
      <section>
        <p class="panel__k">Evidence requests</p>
        ${tasks.length ? tasks.map((task) => `<div class="decision">
          <p>${esc(taskName(task))} · ${badge(titleCase(task.state), toneFor(task.state))}</p>
          <p class="fine">${esc(plural((task.submissions || []).length, "submission"))} · expires ${esc(shortDate(task.expires_at))}</p>
        </div>`).join("") : `<p class="quiet">No counterparty request on this case.</p>`}
      </section>
    </div>`}

    <section class="record__timeline">
      <p class="panel__k">Audit chain · ${esc(plural(events.length, "event"))}</p>
      ${events.length ? `<ol class="timeline">${events.map((event) => `<li>
        <div class="timeline__meta"><span class="mono">#${esc(event.seq)}</span><time>${esc(dateTime(event.occurred_at_utc || event.occurred_at))}</time></div>
        <div class="timeline__body"><h3>${esc(eventTitle(event.event_type))}</h3>
          <p class="fine">${esc(actorName(event.actor_ref, "Server", actorNames))}${event.loan_version == null ? "" : ` · loan version ${esc(event.loan_version)}`}</p>
          <details class="tech"><summary>Receipt</summary><pre>${esc(JSON.stringify(event, null, 2))}</pre></details></div>
      </li>`).join("")}</ol>` : `<p class="quiet">No events.</p>`}
    </section>
  </article>`;
}

/* A search redraws the whole screen: the focus goes back to the search box. */
async function search() {
  await viewActivity();
  if (showing("activity") && document.activeElement === document.body) document.querySelector('[data-search] [name="q"]')?.focus();
}

function wire() {
  document.querySelector("[data-search]")?.addEventListener("submit", (event) => {
    event.preventDefault();
    state.q = event.target.querySelector('[name="q"]').value.trim();
    state.selected = null;
    search();
  });
  document.querySelector("[data-clear]")?.addEventListener("click", () => {
    state.q = ""; state.selected = null; search();
  });
  // The list was drawn again: bring the chosen case back into its view without moving the page.
  const list = document.querySelector(".audit-index .audit-list");
  const chosen = list?.querySelector(".is-selected");
  if (chosen) list.scrollTop = chosen.offsetTop - list.offsetTop - list.clientHeight / 2;
  document.querySelectorAll("[data-case]").forEach((button) => {
    button.addEventListener("click", async () => {
      const typed = document.querySelector('[data-search] [name="q"]')?.value ?? "";
      state.selected = button.dataset.case;
      await viewActivity(true);
      const input = document.querySelector('[data-search] [name="q"]');
      if (input) input.value = typed;
    });
  });
  document.querySelector("[data-verify]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    const output = document.getElementById("verify-output");
    await busy(button, async () => {
      output.innerHTML = loading("Asking the server to verify the chain");
      try {
        const result = await api.verifyAudit(button.dataset.verify);
        output.innerHTML = notice(result.valid ? "Chain verified" : "Chain does not verify",
          `<p>${esc(result.integrity_note || (result.valid ? "Every receipt links to its predecessor." : "A receipt is missing or altered."))}</p>
           <p class="fine">${esc(result.checked ?? 0)} events checked · head ${esc(String(result.head_hash || "").slice(0, 18))}…</p>`,
          result.valid ? "ok" : "bad");
      } catch (error) {
        output.innerHTML = errorNotice(error, { retry: "Verify again" });
        wireRetry(() => button.click());
      }
    });
  });
}
