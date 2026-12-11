/* Portfolio. Same query and cursor semantics for both compositions; the
 * instrument reads as a working list, the ledger as a register.
 *
 * Pagination keeps the server's cursor and appends until it is exhausted —
 * the earlier implementation dropped its control after the second page. */
import {
  api, comp, esc, canCreateLoan, money, shortDate, readinessLabel,
  badge, statusBadge, paint, skeleton, errorNotice, wireRetry, plural, plainMoney,
} from "../core.js";

const FILTERS = [
  ["", "All files"],
  ["HELD", "Held"],
  ["READY_FOR_EXTERNAL_REVIEW", "Ready for external review"],
  ["REVIEW_READY", "Awaiting confirmation"],
  ["INCOMPLETE", "Incomplete"],
];

const query = { q: "", readiness: "" };

export async function viewPortfolio() {
  paint(skeleton(5));
  try {
    const [page, dashboard] = await Promise.all([
      api.loans({ ...query, limit: 12 }),
      api.dashboard().catch(() => ({ required_cures: [] })),
    ]);
    const cure = new Map((dashboard.required_cures || []).map((row) => [row.loan_id, row]));
    paint(shell(page, cure));
    wire();
  } catch (error) {
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewPortfolio());
  }
}

function shell(page, cure) {
  const items = page.items || [];
  const total = page.total_matching ?? items.length;
  const ledger = comp === "ledger";

  const filters = `<form class="filters${ledger ? " filters--ledger" : ""}" role="search" data-filters>
    <label class="filters__q"><span class="kicker">Search</span>
      <input type="search" name="q" value="${esc(query.q)}" placeholder="Case reference or loan id" aria-label="Search cases"></label>
    <label class="filters__r"><span class="kicker">Readiness</span>
      <select name="readiness" aria-label="Filter by readiness">${FILTERS.map(([value, label]) => `<option value="${esc(value)}"${query.readiness === value ? " selected" : ""}>${esc(label)}</option>`).join("")}</select></label>
    <button class="btn" type="submit">Apply</button>
  </form>`;

  const table = `<div id="portfolio-results">${items.length ? register(items, cure, total, page.next_cursor) : empty(page)}</div>`;

  if (ledger) {
    return `<div class="page portfolio portfolio--l">
      <header class="l-folio"><p>Verdict · portfolio register</p><p>${esc(plural(total, "case"))} matching</p></header>
      <div class="l-portfolio-head">
        <div><p class="kicker">Portfolio</p><h1>Every closing file this organisation holds.</h1>
          <p class="deck">Readiness describes where the file stands. Cure is the fee tolerance remedy the server
            computed, not a percentage of the loan and not a funding instruction.</p></div>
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
    <div class="i-portfolio-summary">
      <span><b>${esc(total)}</b> matching</span>
      <span class="fine">Readiness is server-reported · cure is server-computed</span>
      <a class="linkish" href="#/overview">Back to overview</a>
    </div>
    ${table}
  </div>`;
}

function empty(page) {
  const filtered = query.q || query.readiness;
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
    <thead><tr><th>Case</th><th>Closing</th><th>Status</th><th class="num">Cure required</th><th class="num">Version</th><th><span class="sr-only">Open</span></th></tr></thead>
    <tbody>${items.map((loan) => {
      const row = cure.get(loan.loan_id);
      return `<tr>
        <td data-label="Case"><a href="#/loans/${esc(loan.loan_id)}/examine">${esc(loan.external_ref || loan.loan_id)}</a>
          <span class="fine">${esc(loan.product_type ? loan.product_type.replace(/_/g, " ").toLowerCase() : "")}</span></td>
        <td data-label="Closing">${esc(shortDate(loan.closing_date))}</td>
        <td data-label="Status">${statusBadge(loan.readiness)}</td>
        <td data-label="Cure required" class="num">${row ? esc(plainMoney(row.required_cure_minor)) : "—"}</td>
        <td data-label="Version" class="num">v${esc(loan.version)}</td>
        <td class="num"><a href="#/loans/${esc(loan.loan_id)}/examine" aria-label="Examine ${esc(loan.external_ref || "")}">→</a></td>
      </tr>`;
    }).join("")}</tbody>
  </table>
  <div class="pager">
    <span>${esc(plural(items.length, "case"))} shown of ${esc(total)} matching</span>
    ${nextCursor ? `<button class="btn" type="button" data-more data-cursor="${esc(nextCursor)}">Load more cases</button>` : `<span class="fine">End of register</span>`}
  </div>`;
}

function wire() {
  const form = document.querySelector("[data-filters]");
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    query.q = form.querySelector('[name="q"]').value.trim();
    query.readiness = form.querySelector('[name="readiness"]').value;
    await reload();
  });
  document.querySelector("[data-clear]")?.addEventListener("click", async () => {
    query.q = ""; query.readiness = "";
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
          <td data-label="Cure required" class="num">${row ? esc(plainMoney(row.required_cure_minor)) : "—"}</td>
          <td data-label="Version" class="num">v${esc(loan.version)}</td>
          <td class="num"><a href="#/loans/${esc(loan.loan_id)}/examine">→</a></td></tr>`;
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
