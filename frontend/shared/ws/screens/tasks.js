/* Evidence work.
 *
 * Closer: the requests they have issued, plus their personal queue.
 * Counterparty: exactly one assigned request, the permitted fields, and the
 * server's submission receipt. No portfolio, no other cases. */
import {
  api, comp, esc, isPeer, can, role, shortDate, titleCase,
  badge, toneFor, paint, skeleton, loading, errorNotice, wireRetry, notice, toast,
  plural, busy, me, taskReceipt,
} from "../core.js";
import { taskFields } from "../../../lib/contracts.js";
import { toMinor } from "../../../lib/format.js";
import { receiptMarkup, requestLabel, requestPhrase } from "../presentation.js";

/* Receipts are read from the server on every visit. No submission content is
 * kept in sessionStorage; a fresh authenticated session can re-read it. */
const state = { receipts: [], receiptError: null, notice: "", taskId: null };

async function loadReceipts(task, submissionId = null) {
  const ids = new Set((task.submissions || []).map((submission) => submission.submission_id).filter(Boolean));
  if (submissionId) ids.add(submissionId);
  // The task detail carries the submission identities; each receipt is then read
  // from its own route, which enforces the same scoped access.
  const receipts = [];
  for (const id of ids) {
    try { receipts.push(await taskReceipt(task.task_id, id)); }
    catch (error) { if (error.status !== 404) throw error; }
  }
  return receipts.sort((a, b) => String(b.received_at || b.created_at || "").localeCompare(String(a.received_at || a.created_at || "")));
}

export async function viewTasks() {
  if (isPeer()) return viewTask(null);
  paint(skeleton(4));
  try {
    const [queuePage, loansPage] = await Promise.all([
      api.queue({ mine: true, limit: 12 }).catch(() => ({ items: [] })),
      api.loans({ limit: 8 }),
    ]);
    const loans = (loansPage.items || []).slice(0, 8);
    const pages = await Promise.all(loans.map((loan) => api.tasks(loan.loan_id).catch(() => ({ items: [] }))));
    const requests = pages.flatMap((page, index) => (page.items || []).map((task) => ({
      ...task,
      loanRef: loans[index].external_ref,
      loanId: loans[index].loan_id,
    }))).sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    const queue = (queuePage.items || []).filter((item) => item.actionable_by_me);
    paint(comp === "ledger" ? ledger(requests, queue, loans.length) : instrument(requests, queue, loans.length));
  } catch (error) {
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewTasks());
  }
}

function requestTable(requests, ledger = false) {
  if (!requests.length) {
    return `<div class="quiet quiet--box"><p>No evidence has been requested.</p>
      <p class="fine">Open a case, select a finding, and request only what the counterparty can authoritatively confirm.</p>
      <a class="btn" href="#/loans">Open a case</a></div>`;
  }
  return `<table class="dt${ledger ? " dt--l" : ""}">
    <caption class="sr-only">Evidence requests issued by this organisation</caption>
    <thead><tr><th>Case</th><th>Request</th><th>State</th><th>Submitted</th><th>Expires</th></tr></thead>
    <tbody>${requests.map((task) => `<tr>
      <td data-label="Case"><a href="#/loans/${esc(task.loanId || task.loan_id)}/requests">${esc(task.loanRef || "Case")}</a></td>
      <td data-label="Request">${esc(requestLabel(task))}<span class="fine mono">${esc(task.task_id)}</span></td>
      <td data-label="State">${badge(titleCase(task.state), toneFor(task.state))}</td>
      <td data-label="Submitted">${esc(plural((task.submissions || []).length, "submission"))}</td>
      <td data-label="Expires">${esc(shortDate(task.expires_at))}</td></tr>`).join("")}</tbody></table>`;
}

function queueList(queue) {
  if (!queue.length) {
    return `<div class="quiet"><p>No action is assigned to you.</p><p class="fine">Open a case to examine its findings or prepare a correction.</p></div>`;
  }
  return `<div class="rows">${queue.map((item) => `<a class="row" href="#/loans/${esc(item.loan_id)}/examine">
    <span class="row__ref">${esc(item.loan_ref || "Case")}</span>
    <span class="row__what">${esc(item.headline || titleCase(item.next_action || "Review"))}</span>
    <span class="row__meta">${badge(titleCase(item.next_action || "Open"), "signal")}</span>
    <span class="row__go" aria-hidden="true">→</span></a>`).join("")}</div>`;
}

function instrument(requests, queue, caseCount) {
  return `<div class="page tasks tasks--i">
    <header class="i-head">
      <div><p class="kicker">Evidence · ${esc(plural(requests.length, "request"))}</p><h1>Tasks</h1>
        <p class="lede">What the counterparties owe this portfolio, and what is assigned to you. A request never changes a lender figure.</p></div>
      <div class="i-head__act"><a class="btn" href="#/loans">Open a case</a></div>
    </header>
    <section class="panel">
      <div class="panel__head"><h2>Evidence requests</h2><span>${esc(plural(caseCount, "case"))} read</span></div>
      ${requestTable(requests)}
    </section>
    <div class="tasks-grid">
      <section class="panel">
        <div class="panel__head"><h2>Your queue</h2><span>${esc(queue.length)}</span></div>
        ${queueList(queue)}
      </section>
      <aside class="panel panel--quiet">
        <p class="panel__k">What a request can do</p>
        <p>It asks one organisation to confirm permitted fields. The submission is validated by the server and attached to the case;
          it does not alter disclosed fees, the cure or the APR. Those require a correction and an independent decision.</p>
      </aside>
    </div>
  </div>`;
}

function ledger(requests, queue, caseCount) {
  return `<div class="page tasks tasks--l">
    <header class="l-folio"><p>Verdict · evidence</p><p>${esc(plural(requests.length, "request"))}</p></header>
    <div class="l-lead l-lead--compact">
      <div class="l-lead__copy"><p class="kicker">Evidence</p><h1>Independent confirmation is a request, not an edit.</h1>
        <p class="deck">A title agent or insurer receives one scoped request. Their submission is evidence on the record;
          the lender's figures still need a separate correction and an independent decision.</p></div>
      <aside class="l-lead__figs"><p><span>Requests</span><strong>${esc(requests.length)}</strong></p>
        <p><span>Cases read</span><strong>${esc(caseCount)}</strong></p>
        <p><span>Yours</span><strong>${esc(queue.length)}</strong></p></aside>
    </div>
    <section class="l-sheet">
      <div class="l-col__head"><h2>Requests issued</h2><span>${esc(plural(requests.length, "request"))}</span></div>
      ${requestTable(requests, true)}
    </section>
    <section class="l-sheet">
      <div class="l-col__head"><h2>On your desk</h2><span>Assigned actions</span></div>
      ${queueList(queue)}
    </section>
  </div>`;
}

/* ── counterparty ───────────────────────────────────────────────────────── */

function fieldMarkup(name, field) {
  const id = `tf-${name}`;
  if (field.type === "enum") {
    return `<label class="field" for="${id}"><span>${esc(field.label)}${field.required ? " *" : ""}</span>
      <select id="${id}" name="${name}" ${field.required ? 'aria-required="true"' : ""}>
        ${(field.options || []).map((option) => `<option value="${esc(option)}">${esc(titleCase(option))}</option>`).join("")}</select></label>`;
  }
  return `<label class="field" for="${id}"><span>${esc(field.label)}${field.required ? " *" : ""}</span>
    <input id="${id}" name="${name}" ${field.type === "money" ? 'inputmode="decimal" placeholder="0.00"' : field.type === "date" ? 'placeholder="YYYY-MM-DD"' : name === "open_exception" ? 'placeholder="Optional: describe any unresolved policy exception"' : ""} ${field.required ? 'aria-required="true"' : ""}>
    ${field.type === "money" ? `<span class="hint">Dollars and cents, e.g. 1,450.00.</span>` : name === "open_exception" ? `<span class="hint">Leave blank if no unresolved underwriting or coverage exception remains.</span>` : ""}</label>`;
}

export async function viewTask(taskId) {
  if (state.taskId !== taskId) { state.receipts = []; state.receiptError = null; state.notice = ""; state.taskId = taskId; }
  paint(loading("Reading your assigned request"));
  let task = null;
  try {
    if (taskId) task = await api.task(taskId);
    else {
      const page = await api.assignedTasks();
      task = (page.items || [])[0] || null;
    }
  } catch (error) {
    // Access can end while the page is open (or before a fresh sign-in). That is
    // not a generic failure: the request is gone for this account, and the
    // record it produced is not.
    if ([401, 403, 404].includes(error.status)) {
      paint(ended(error));
      return;
    }
    paint(`<div class="page">${errorNotice(error, { retry: "Reload" })}</div>`);
    wireRetry(() => viewTask(taskId));
    return;
  }
  if (task?.access_revoked) {
    paint(ended({ status: 403, message: "access revoked" }));
    return;
  }
  if (!task) {
    paint(`<div class="page peer">
      <header class="peer__head"><p class="kicker">Evidence request</p><h1>Nothing is assigned to this account.</h1>
        <p class="lede">A request appears here when a closing team assigns one to your organisation. It is scoped to one case.</p></header>
      ${me().peer ? "" : `<a class="btn" href="#/overview">Back to the workspace</a>`}
    </div>`);
    return;
  }
  try { state.receipts = await loadReceipts(task); state.receiptError = null; }
  catch (error) { state.receipts = []; state.receiptError = error; }
  paint(peer(task));
  wirePeer(task);
}

/* A revoked request is not a missing page: the closing team ended access to
 * this one request. Anything already submitted stays on the lender's case. */
function ended(error) {
  const signedOut = error?.status === 401;
  return `<div class="page peer peer--ended">
    <header class="peer__head">
      <p class="kicker">Evidence request · closed to this account</p>
      <h1>${signedOut ? "This session has ended." : "This request is no longer available to this account."}</h1>
      <p class="lede">${signedOut
        ? "Sign in again to continue. If this request was withdrawn by the closing team, it will not reappear."
        : "The closing team has ended access to this request. You cannot read it or submit to it any more."}</p>
    </header>
    <div class="peer__grid">
      <section class="panel">
        <div class="panel__head"><h2>What this does not change</h2><span>Preserved</span></div>
        <p>Evidence you already submitted stays on the lender's case and in its audit record. Ending access withdraws the request; it does not erase the record or alter a lender figure.</p>
        <p class="fine">Only this request is affected. Any other request assigned to your organisation keeps working.</p>
        ${signedOut ? `<a class="btn btn--primary" href="signin.html?next=app.html">Sign in again</a>` : ""}
      </section>
      <aside class="peer__side">
        <section class="panel panel--quiet">
          <p class="panel__k">If this is unexpected</p>
          <p>Ask the closing team that issued the request whether it was withdrawn or replaced. A replacement arrives as a new request, with its own single-use code.</p>
        </section>
      </aside>
    </div>
  </div>`;
}

function peer(task) {
  const spec = taskFields(task.kind);
  const permitted = task.permitted_fields?.length ? new Set(task.permitted_fields) : null;
  const fields = Object.entries(spec).filter(([name]) => !permitted || permitted.has(name));
  const usable = task.state === "INVITED";
  const latest = state.receipts[0] || (task.submissions || [])[0];
  const validated = task.state === "VALIDATED";
  const hasReceipt = Boolean(latest);
  const ledger = comp === "ledger";
  const heading = validated ? "Evidence recorded" : task.state === "REJECTED" ? "Evidence needs attention" : requestLabel(task);

  return `<div class="page peer${ledger ? " peer--l" : ""}">
    <header class="peer__head">
      <p class="kicker">Evidence request · scoped to one case</p>
      <h1>${esc(heading)}</h1>
      <p class="lede">${validated ? (hasReceipt ? "Your submission was received and validated. This receipt is read from the server record, not from this browser."
        : "The server reports this request validated. Its receipt could not be read on this visit; try again below.")
        : usable ? "Provide only the fields below. The server refuses anything outside this request."
          : task.state === "REJECTED" ? "Ask the closing team for a new invitation. This request is closed. Review the receipt below before resubmitting."
          : "This request is not open for submission."}</p>
      <div class="peer__meta">
        <span>${badge(titleCase(task.state), toneFor(task.state))}</span>
        <span>${task.loan_ref ? `Case ${esc(task.loan_ref)}` : "One case, scoped by invitation"}</span>
        <span>Due ${esc(shortDate(task.expires_at))}</span>
      </div>
    </header>

    ${state.notice ? `<div class="peer__receipt">${state.notice}</div>` : ""}
    ${state.receiptError ? `<div class="peer__receipt">${errorNotice(state.receiptError, { retry: "Read receipt again" })}</div>` : ""}

    <div class="peer__grid">
      <section class="panel peer__form">
        <div class="panel__head"><h2>${validated ? "Submitted evidence" : "What to provide"}</h2><span>${fields.length} permitted fields</span></div>
        ${task.instructions ? `<p>${esc(task.instructions)}</p>` : ""}
        ${usable ? `<form data-task-form novalidate>
          ${fields.map(([name, field]) => fieldMarkup(name, field)).join("")}
          <p class="fine">Fields marked * are required. Enter amounts in dollars. A bound binder also needs coverage.
            This submission is evidence only; it does not change the lender's disclosed figures.</p>
          <div id="task-error" role="alert"></div>
          <button class="btn btn--primary" type="submit">Submit evidence</button>
        </form>`
          : latest ? receiptMarkup([latest]) : `<div class="quiet"><p>${validated ? "The server records this request as validated, but its receipt is not available here yet." : "The request cannot be submitted in its current state."}</p>${validated ? `<button class="btn" type="button" data-retry-receipts>Read receipt from the server</button>` : ""}</div>`}
      </section>
      <aside class="peer__side">
        <section class="panel">
          <p class="panel__k">${validated ? "The request on record" : "What this request is for"}</p>
          <p>${validated
            ? `The closing team requested ${esc(requestPhrase(task))} for this case. The server validated the submission; no lender figure was changed by it.`
            : `The closing team requested ${esc(requestPhrase(task))} for this case. The server permits only the fields below.`}</p>
          <p class="fine">Requested by the closing team${task.loan_ref ? ` · case ${esc(task.loan_ref)}` : ""}${task.expected_version != null ? ` · version ${esc(task.expected_version)}` : ""}</p>
          <details class="tech"><summary>Reference identifier</summary><p class="mono fine">${esc(task.task_id)}</p></details>
        </section>
        <section class="panel panel--quiet">
          <p class="panel__k">${validated ? "After the submission" : "Confirmation"}</p>
          <p>${validated
            ? "The server validated the fields and recorded this receipt. The closing team sees the evidence; you cannot see other cases, lender figures or decisions."
            : "After submission, the server validates the fields and returns a receipt with its state and the fields the closing team can see."}</p>
          ${validated ? "" : `<p class="fine">You cannot see other cases, lender figures or decisions from this account.</p>`}
        </section>
        ${latest && usable ? `<section class="panel"><p class="panel__k">Previous submission</p>${receiptMarkup([latest])}</section>` : ""}
      </aside>
    </div>
  </div>`;
}

function wirePeer(task) {
  const retry = document.querySelector("[data-retry-receipts]");
  if (retry) retry.addEventListener("click", async () => {
    retry.disabled = true;
    retry.textContent = "Reading…";
    state.notice = "";
    await viewTask(task.task_id === undefined ? null : task.task_id);
  });
  const form = document.querySelector("[data-task-form]");
  if (!form) return;
  if (task.requested_fee_key && form.elements.fee_key) {
    form.elements.fee_key.value = task.requested_fee_key;
    form.elements.fee_key.readOnly = true;
  }
  const syncCoverageRequired = () => {
    const bound = form.elements.binder_status?.value === "BOUND";
    const cov = form.elements.coverage_amount_minor;
    if (!cov) return;
    cov.toggleAttribute("aria-required", bound);
    const labelSpan = cov.closest("label")?.querySelector(":scope > span");
    if (labelSpan) labelSpan.textContent = bound ? "Coverage amount *" : "Coverage amount";
  };
  form.elements.binder_status?.addEventListener("change", syncCoverageRequired);
  syncCoverageRequired();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorBox = document.getElementById("task-error");
    const spec = taskFields(task.kind);
    const permitted = task.permitted_fields?.length ? new Set(task.permitted_fields) : null;
    const fields = {};
    let invalid = false;
    errorBox.innerHTML = "";
    for (const [name, field] of Object.entries(spec)) {
      if (permitted && !permitted.has(name)) continue;
      const node = form.querySelector(`[name="${name}"]`);
      const raw = (node?.value || "").trim();
      node?.removeAttribute("aria-invalid");
      const coverage = name === "coverage_amount_minor" && form.elements.binder_status?.value === "BOUND";
      const invalidMoney = field.type === "money" && raw && (!/^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(raw)
        || !Number.isSafeInteger(toMinor(raw)));
      if ((field.required && !raw) || invalidMoney || (coverage && !(toMinor(raw) > 0))) {
        node?.setAttribute("aria-invalid", "true");
        invalid = true;
        continue;
      }
      if (!raw) continue;
      fields[name] = field.type === "money" ? toMinor(raw) : raw;
    }
    if (invalid) {
      errorBox.innerHTML = notice("Complete the required fields", "<p>Check the highlighted fields. A bound binder requires positive coverage. Enter dollars with up to two decimal places.</p>", "bad");
      form.querySelector('[aria-invalid="true"]')?.focus();
      return;
    }
    const button = form.querySelector("[type=submit]");
    await busy(button, async () => {
      try {
        const result = await api.submitTask(task.task_id, { fields });
        const submissionId = result.submission_id ?? result.submission?.submission_id ?? null;
        state.notice = notice(
          result.state === "VALIDATED" ? "Evidence accepted by the server" : "Evidence received — needs attention",
          `<p>${result.state === "VALIDATED" ? "The closing team can see this on the case." : "The server returned reasons; the closing team will review them."}</p>
           <p class="fine">State ${esc(result.state || "—")}${result.applied_version != null ? ` · applied to v${esc(result.applied_version)}` : ""}${submissionId ? ` · submission ${esc(submissionId)}` : ""}</p>
           <p class="fine">The receipt is read back from the server now; this browser is not the record.</p>`,
          result.state === "VALIDATED" ? "ok" : "warn");
        let fresh = task;
        try { fresh = await api.task(task.task_id) || task; } catch { /* the accepted submission is already durable */ }
        try { state.receipts = await loadReceipts(fresh, submissionId); state.receiptError = null; }
        catch (error) { state.receipts = []; state.receiptError = error; }
        toast(result.state === "VALIDATED" ? "Evidence submitted" : "Submitted with reasons", result.state === "VALIDATED" ? "ok" : "warn");
        paint(peer(fresh));
        wirePeer(fresh);
      } catch (error) {
        errorBox.innerHTML = errorNotice(error, { retry: "Try again" });
        wireRetry(() => form.requestSubmit());
      }
    });
  });
}
