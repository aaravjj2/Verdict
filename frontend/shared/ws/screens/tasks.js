/* Evidence work.
 *
 * Closer: the requests they have issued, plus their personal queue.
 * Counterparty: exactly one assigned request, the permitted fields, and the
 * server's submission receipt. No portfolio, no other cases. */
import {
  api, comp, esc, isPeer, can, role, shortDate, titleCase,
  badge, toneFor, paint, skeleton, loading, errorNotice, wireRetry, notice, toast,
  plural, busy, me, taskReceipt,
  showTop, signInAgain, showing, working, focusHeading,
} from "../core.js";
import { taskFields } from "../../../lib/contracts.js";
import { comparePriority } from "./portfolio.js";
import { actionLabel, receiptMarkup, requestLabel, requestPhrase } from "../presentation.js";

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
  if (!showing("tasks")) return;
  paint(skeleton(4));
  try {
    const [queuePage, loansPage] = await Promise.all([
      api.queue({ mine: true, limit: 500 }),
      api.portfolio({ limit: 500 }),
    ]);
    // A comparison case can hold no request.
    const loans = (loansPage.items || []).filter(l => l.readiness !== "COMPARISON_ONLY").sort(comparePriority);
    const withRequests = loans.filter(l => l.open_task_count).concat(loans.filter(l => !l.open_task_count).slice(0, 8));
    const pages = await Promise.all(withRequests.map(loan => api.tasks(loan.loan_id)));
    const requests = pages.flatMap((page, index) => (page.items || []).map((task) => ({
      ...task,
      loanRef: withRequests[index].external_ref,
      loanId: withRequests[index].loan_id,
    }))).sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    const queue = (queuePage.items || []).filter(item => item.actionable_by_me);
    const order = new Map(loans.map((loan, i) => [loan.loan_id, i]));
    queue.sort((a, b) => (order.get(a.loan_id) ?? Infinity) - (order.get(b.loan_id) ?? Infinity));
    const loansCut = Boolean(loansPage.has_more_loans || loansPage.next_cursor);
    const queueCut = Boolean(queuePage.has_more_loans || queuePage.next_cursor);
    const loaded = (loansPage.items || []).length;
    const cutNote = loansCut
      ? `<p class="fine">${loaded ? `Only the first ${esc(plural(loaded, "case"))} ${loaded === 1 ? "was" : "were"} read.` : "Only the first page of cases was read."} Open <a href="#/loans">Loans</a> to see all.</p>`
      : queueCut
        ? `<p class="fine">Only the first page of your queue was read. Open <a href="#/loans">Loans</a> to see all.</p>`
        : "";
    if (!showing("tasks")) return;
    paint(comp === "ledger" ? ledger(requests, queue, withRequests.length, cutNote) : instrument(requests, queue, withRequests.length, cutNote));
  } catch (error) {
    if (!showing("tasks")) return;
    paint(`<div class="page">${errorNotice(error, { retry: "Try again" })}</div>`);
    wireRetry(() => viewTasks());
  }
}

function requestTable(requests, ledger = false) {
  if (!requests.length) {
    return `<div class="quiet quiet--box"><p>No evidence has been requested.</p>
      <p class="fine">${can("task.create") ? "Open a case, select a finding, and request only what the counterparty can authoritatively confirm."
        : "Requests appear here once a closing specialist sends one."}</p>
      <a class="btn" href="#/loans">Open a case</a></div>`;
  }
  return `<table class="dt${ledger ? " dt--l" : ""}">
    <caption class="sr-only">Evidence requests issued by this organization</caption>
    <thead><tr><th>Case</th><th>Request</th><th>State</th><th>Submitted</th><th>Expires</th></tr></thead>
    <tbody>${requests.map((task) => `<tr>
      <td data-label="Case"><a href="#/loans/${esc(task.loanId || task.loan_id)}/requests">${esc(task.loanRef || "Case")}</a></td>
      <td data-label="Request">${esc(requestLabel(task))}${task.assignee_name ? `<span class="fine">${esc(task.assignee_name)}</span>` : ""}</td>
      <td data-label="State">${badge(task.state === "INVITED" ? (task.kind === "INSURANCE_BINDER" ? "Waiting on insurer" : "Waiting on title agent") : titleCase(task.state), toneFor(task.state))}</td>
      <td data-label="Submitted">${esc(plural((task.submissions || []).length, "submission"))}</td>
      <td data-label="Expires">${esc(shortDate(task.expires_at))}</td></tr>`).join("")}</tbody></table>`;
}

function queueList(queue) {
  if (!queue.length) {
    return `<div class="quiet"><p>No action is assigned to you.</p><p class="fine">${can("proposal.create") || can("proposal.decide") ? "Open a case to examine its findings or prepare a correction." : "Open a case to read its record."}</p></div>`;
  }
  return `<div class="rows">${queue.map((item) => `<a class="row" href="#/loans/${esc(item.loan_id)}/examine">
    <span class="row__ref">${esc(item.loan_ref || "Case")}</span>
    <span class="row__what">${esc(item.headline || titleCase(item.next_action || "Review"))}</span>
    <span class="row__meta">${badge(actionLabel(item.next_action, titleCase(item.next_action || "Open")), "signal")}</span>
    <span class="row__go" aria-hidden="true">→</span></a>`).join("")}</div>`;
}

function instrument(requests, queue, caseCount, cutNote = "") {
  const open = requests.filter(t => ["INVITED", "CREATED"].includes(t.state));
  const closed = requests.filter(t => !open.includes(t));
  return `<div class="page tasks tasks--i">
    <header class="i-head">
      <div><h1>Tasks</h1></div><a class="btn" href="#/loans">All loans</a>
    </header>
    <section class="panel">
      <div class="panel__head"><h2>Your queue</h2><span>${esc(plural(queue.length, "action"))}</span></div>
      ${queueList(queue)}
    </section>
    <section class="panel">
      <div class="panel__head"><h2>Awaiting evidence</h2><span>${esc(plural(open.length, "request"))}</span></div>
      ${open.length ? requestTable(open) : '<p class="quiet">No open requests in these cases.</p>'}
    </section>
    ${closed.length ? `<details class="panel task-history">
      <summary>Closed requests · ${closed.length}</summary>
      ${requestTable(closed)}
    </details>` : ""}
    ${cutNote}
    <p class="fine">Showing requests from ${esc(plural(caseCount, "case"))}. Open a case in <a href="#/loans">Loans</a> for its complete record.</p>
  </div>`;
}

function ledger(requests, queue, caseCount, cutNote = "") {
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
    ${cutNote}
  </div>`;
}

/* ── counterparty ───────────────────────────────────────────────────────── */

const BINDER_STATUS = {
  BOUND: "Coverage is confirmed.",
  PENDING: "The insurer has not confirmed coverage yet.",
  EXCEPTION: "An issue needs review. Describe it under Open issue.",
  CANCELLED: "The insurer has cancelled coverage.",
};
const hints = {
  binder_status: "Bound confirms coverage. Pending means unconfirmed. Exception flags an issue. Cancelled ends coverage.",
  coverage_amount_minor: "Dwelling coverage limit in dollars, for example $450,000.00. Required when bound.",
  annual_premium_minor: "The yearly cost of this policy in dollars.",
  effective_date: "The date coverage starts. Required when bound.",
  open_exception: "Describe any unresolved issue with the policy. Leave blank if none.",
  amount_minor: "Enter the corrected fee in dollars and cents.",
};

function fieldMarkup(name, field) {
  const id = `tf-${name}`;
  const hint = hints[name];
  const attributes = `id="${id}" name="${esc(name)}"${field.required ? " required" : ""} aria-describedby="${hint ? `${id}-hint ` : ""}${id}-error"`;
  const input = field.type === "enum"
    ? `<select ${attributes}><option value="">Choose a status</option>
        ${field.options.map(value => `<option value="${esc(value)}">${esc(titleCase(value))}</option>`).join("")}</select>`
    : `<input ${attributes} ${field.type === "money" ? 'inputmode="decimal"' : field.type === "date" ? 'type="date"' : name === "open_exception" ? 'placeholder="Describe the issue"' : ""}>`;
  return `<div class="field"><label for="${id}">${esc(field.label)}${field.required ? " *" : ""}</label>
    ${input}${hint ? `<span class="hint" id="${id}-hint">${esc(hint)}</span>` : ""}<span class="error" id="${id}-error"></span></div>`;
}

export function evidenceAmount(text) {
  if (!/^\$?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(text)) return null;
  const [whole, cents = ""] = text.replace(/[$,]/g, "").split(".");
  const amount = Number(whole + cents.padEnd(2, "0"));
  return Number.isSafeInteger(amount) ? amount : null;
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
        <p class="lede">A request appears here when a closing team assigns one to your organization. It is scoped to one case.</p></header>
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
  const signedOut = error?.status === 401 && error.code !== "REQUEST_WITHDRAWN";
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
        <p class="fine">Only this request is affected. Any other request assigned to your organization keeps working.</p>
        ${signedOut ? `<a class="btn btn--primary" href="${signInAgain()}">Sign in again</a>` : ""}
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
  const heading = validated ? "Evidence recorded" : requestLabel(task);

  return `<div class="page peer${ledger ? " peer--l" : ""}">
    <header class="peer__head">
      <p class="kicker">Evidence request · one case</p>
      <h1>${esc(heading)}</h1>
      <p class="lede">${validated ? (hasReceipt ? "Your submission was received and validated. This receipt is read from the closing record."
        : "The server reports this request validated. Its receipt could not be read on this visit; try again below.")
        : usable ? "Confirm the requested details for the closing team. Only this request is visible to you."
          : task.state === "REJECTED" ? "Ask the closing team for a new invitation. This request is closed."
          : "This request is not open for submission."}</p>
      <div class="peer__meta">
        <span>${badge(usable ? "Your response needed" : titleCase(task.state), toneFor(task.state))}</span>
        ${task.loan_ref ? `<span>Case ${esc(task.loan_ref)}</span>` : ""}
        ${usable ? `<span>Due ${esc(shortDate(task.expires_at))}</span>` : ""}
      </div>
    </header>

    ${state.notice ? `<div class="peer__receipt">${state.notice}</div>` : ""}
    ${state.receiptError ? `<div class="peer__receipt">${errorNotice(state.receiptError, { retry: "Read receipt again" })}</div>` : ""}

    <div class="peer__grid">
      <section class="panel peer__form">
        <div class="panel__head"><h2>${usable ? "What to provide" : "Submission record"}</h2><span>${usable ? "* Required" : "Closed"}</span></div>
        ${task.instructions ? `<p>${esc(task.instructions)}</p>` : ""}
        ${usable ? `<form data-task-form novalidate>
          ${fields.map(([name, field]) => fieldMarkup(name, field)).join("")}
          <p class="fine">After submission, you’ll receive a receipt. The closing team can review your evidence. This does not change the disclosed figures.</p>
          <div id="task-error" role="alert"></div>
          <button class="btn btn--primary" type="submit">Submit evidence</button>
        </form>`
          : latest ? receiptMarkup([latest]) : `<div class="quiet"><p>${validated ? "The server records this request as validated, but its receipt is not available here yet." : "The request cannot be submitted in its current state."}</p>${validated ? `<button class="btn" type="button" data-retry-receipts>Read receipt from the server</button>` : ""}</div>`}
      </section>
      <aside class="peer__side">
        ${me().login_subject ? `<section class="panel">
          <p class="panel__k">To come back later</p>
          <p>Sign in with these and the passphrase you chose.</p>
          <dl class="corr__figs">
            <div><dt>Organization ID</dt><dd class="mono">${esc(me().tenant_id)}</dd></div>
            <div><dt>User ID</dt><dd class="mono">${esc(me().login_subject)}</dd></div>
          </dl>
        </section>` : ""}
        <section class="panel">
          <p class="panel__k">${validated ? "The request on record" : "What this request is for"}</p>
          <p>${validated
            ? `The closing team requested ${esc(requestPhrase(task))} for this case. The server validated the submission; no lender figure was changed by it.`
            : `The closing team requested ${esc(requestPhrase(task))} for this case. Share only the information requested in this form.`}</p>
          <p class="fine">Requested by the closing team${task.loan_ref ? ` · case ${esc(task.loan_ref)}` : ""}${task.expected_version != null ? ` · version ${esc(task.expected_version)}` : ""}</p>
          <details class="tech"><summary>Reference identifier</summary><p class="mono fine">${esc(task.task_id)}</p></details>
        </section>
        <section class="panel panel--quiet">
          <p class="panel__k">${validated ? "After the submission" : "Confirmation"}</p>
          <p>${validated
            ? "The server validated the fields and recorded this receipt. The closing team sees the evidence; you cannot see other cases, lender figures or decisions."
            : "Your receipt shows whether the evidence was accepted. If it is rejected, contact the closing team for a new request."}</p>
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
    if (!working(retry)) return;
    retry.textContent = "Reading…";
    state.notice = "";
    await viewTask(task.task_id === undefined ? null : task.task_id);
    // The whole page was drawn again around the pressed button.
    if (document.activeElement !== document.body) return;
    const again = document.querySelector("[data-retry-receipts]");
    if (again) again.focus(); else focusHeading();
  });
  const form = document.querySelector("[data-task-form]");
  if (!form) return;
  if (task.requested_fee_key && form.elements.fee_key) {
    form.elements.fee_key.value = task.requested_fee_key;
    form.elements.fee_key.readOnly = true;
  }
  const syncCoverageRequired = () => {
    const status = form.elements.binder_status?.value;
    const hint = form.querySelector("#tf-binder_status-hint");
    if (hint) hint.textContent = BINDER_STATUS[status] || hints.binder_status;
    const cov = form.elements.coverage_amount_minor;
    if (!cov) return;
    for (const [node, label] of [[cov, "Coverage amount"], [form.elements.effective_date, "Effective date"]]) {
      if (!node) continue;
      node.required = status === "BOUND";
      node.labels[0].textContent = node.required ? `${label} *` : label;
      node.removeAttribute("aria-invalid");
      form.querySelector(`#${node.id}-error`)?.replaceChildren();
    }
    form.querySelector("#task-error").replaceChildren();
  };
  form.elements.binder_status?.addEventListener("change", syncCoverageRequired);
  syncCoverageRequired();
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const errorBox = document.getElementById("task-error");
    const spec = taskFields(task.kind);
    const permitted = task.permitted_fields?.length ? new Set(task.permitted_fields) : null;
    const fields = {};
    const problems = [];
    errorBox.innerHTML = "";
    for (const [name, field] of Object.entries(spec)) {
      if (permitted && !permitted.has(name)) continue;
      const node = form.querySelector(`[name="${name}"]`);
      const raw = (node?.value || "").trim();
      node?.removeAttribute("aria-invalid");
      const under = form.querySelector(`#tf-${name}-error`);
      if (under) under.textContent = "";
      const amount = field.type === "money" && raw ? evidenceAmount(raw) : null;
      let error;
      if (node.required && !raw) error = `${field.label} is required.`;
      if (field.type === "money" && raw && amount == null) error = `Enter ${field.label.toLowerCase()} in dollars with at most two decimal places.`;
      if (name === "coverage_amount_minor" && node.required && amount === 0) error = "Coverage must be greater than zero for a bound policy.";
      if (field.type === "date" && !node.validity.valid) error = "Enter a valid start date.";
      if (error) {
        node.setAttribute("aria-invalid", "true");
        // Said under the field too: on a phone the summary by the button is off screen.
        if (under) under.textContent = error;
        problems.push(esc(error));
      } else if (raw) fields[name] = field.type === "money" ? amount : raw;
    }
    if (problems.length) {
      errorBox.innerHTML = notice("Check your response", `<p>${problems.join(" ")}</p>`, "bad");
      form.querySelector('[aria-invalid="true"]')?.focus();
      return;
    }
    const button = form.querySelector("[type=submit]");
    // What the server holds now, drawn in place of the form.
    const showRecorded = async (fresh, submissionId) => {
      try { state.receipts = await loadReceipts(fresh, submissionId); state.receiptError = null; }
      catch (error) { state.receipts = []; state.receiptError = error; }
      paint(peer(fresh));
      wirePeer(fresh);
      showTop();
    };
    await busy(button, async () => {
      try {
        const result = await api.submitTask(task.task_id, { fields });
        const submissionId = result.submission_id ?? result.submission?.submission_id ?? null;
        state.notice = notice(
          result.state === "VALIDATED" ? "Evidence accepted by the server" : "Evidence received — needs attention",
          `<p>${result.state === "VALIDATED" ? "The closing team can see this on the case." : "The server returned reasons; the closing team will review them."}</p>
           <p class="fine">${esc(titleCase(result.state || "Received"))}</p>
           <p class="fine">You can reopen this receipt while you have access to the request.</p>`,
          result.state === "VALIDATED" ? "ok" : "warn");
        let fresh = task;
        try { fresh = await api.task(task.task_id) || task; } catch { /* the accepted submission is already durable */ }
        toast(result.state === "VALIDATED" ? "Evidence submitted" : "Submitted with reasons", result.state === "VALIDATED" ? "ok" : "warn");
        await showRecorded(fresh, submissionId);
      } catch (error) {
        if (error.code === "REQUEST_WITHDRAWN") {
          errorBox.innerHTML = notice("This request was withdrawn", "<p>The closing team withdrew this request, so your answer was not recorded.</p>", "warn");
          return;
        }
        if (error.code === "TASK_STALE") {
          errorBox.innerHTML = notice("This request is closed", "<p>The case changed what this request asked about, so your answer was not recorded. Ask the closing team for a new request.</p>", "warn");
          return;
        }
        let failure = error;
        if (error.code === "TASK_NOT_OPEN" && ["SUBMITTED", "VALIDATED", "REJECTED"].includes(error.details?.state)) {
          try {
            const fresh = await api.task(task.task_id);
            state.notice = notice("This request was already answered", "<p>What you entered here was not recorded. The receipt shown is the server's record of the earlier answer.</p>", "warn");
            await showRecorded(fresh, null);
            return;
          } catch (readError) { failure = readError; }
        }
        errorBox.innerHTML = errorNotice(failure, { retry: "Try again" });
        wireRetry(() => form.requestSubmit());
      }
    });
  });
}
