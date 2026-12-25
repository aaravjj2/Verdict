/* Record the draft terms and enter the Loan Estimate here or later. */
import {
  api, comp, esc, can, canCreateLoan, titleCase, plainMoney, paint, loading, errorNotice, sheet, toast, notice, working,
} from "../core.js";
import { LE_FEE_TEMPLATE, assertFee } from "../../../lib/contracts.js";
import { toMinor } from "../../../lib/format.js";

// The person's own calendar date, as YYYY-MM-DD.
const plusDays = (days) => new Date(Date.now() + days * 86400000).toLocaleDateString("en-CA");
const today = () => plusDays(0);

function freshDraft() {
  return {
    reference: `SYN-${new Date().getFullYear()}-${String(Math.floor(Math.random() * 9000) + 1000)}`,
    principal: "412000.00",
    rate: "6.875",
    payment: "2706.90",
    term: "360",
    closing: plusDays(28),
    issued: today(),
    apr: "7.1163",
    financeCharge: "562686.28",
    amountFinanced: "395349.32",
    fees: LE_FEE_TEMPLATE.map((fee) => ({ ...fee })),
  };
}

let draft = freshDraft();
let submitting = false;

const inputRow = (id, label, value, hint = "", type = "text") => `<label class="field" for="${id}">
  <span>${esc(label)}</span>
  <input id="${id}" name="${id}" type="${type}" value="${esc(value)}" ${type === "text" ? 'inputmode="decimal"' : ""} aria-describedby="${id}-hint">
  <span class="hint" id="${id}-hint">${esc(hint)}</span>
  <span class="error" data-error="${id}" role="alert"></span></label>`;

export async function viewNewLoan(loanId) {
  if (!(loanId ? can("loan.edit_draft") : canCreateLoan())) {
    paint(`<div class="page"><div class="quiet quiet--box"><p>This account cannot create a loan.</p>
      <p class="fine">The server grants loan creation to the closing specialist role. Visibility is not the boundary.</p>
      <a class="btn" href="#/loans">Back to loans</a></div></div>`);
    return;
  }
  let loan = null;
  if (loanId) {
    paint(loading("Reading the draft"));
    try { loan = await api.loan(loanId); } catch (error) { paint(errorNotice(error)); return; }
    if (loan.workflow?.next_action !== "ENTER_LOAN_ESTIMATE" || !loan.workflow.actionable_by_me) {
      paint(notice("Loan Estimate entry is unavailable", "<p>Open the case to see its current state.</p>", "bad"));
      return;
    }
  }
  draft = freshDraft();
  const caseDocs = loan ? "#/loans/" + encodeURIComponent(loan.loan_id) + "/documents" : "#/loans";
  const ledger = comp === "ledger";
  paint(`<div class="page newloan${ledger ? " newloan--l" : ""}">
    ${ledger ? `<header class="l-folio"><p>Verdict · new case</p><p>Loan Estimate first</p></header>` : ""}
    <header class="${ledger ? "l-lead l-lead--compact" : "i-head"}">
      <div class="${ledger ? "l-lead__copy" : ""}">
        <p class="kicker">New closing file</p>
        <h1>${loan ? "Enter the Loan Estimate" : "Create a loan without uploading a file"}</h1>
        <p class="${ledger ? "deck" : "lede"}">${loan
          ? "Enter the estimate for " + esc(loan.external_ref) + ". It becomes the baseline for reconciliation."
          : "Enter the loan terms. You can record the Loan Estimate now or save a draft and add it later."}</p>
      </div>
      ${ledger
        ? `<aside class="l-lead__figs nl-leadfigs">
            <p><span>State</span><strong class="num--sm">Not recorded</strong></p>
            <p><span>Creates</span><strong class="num--sm">Version 1</strong></p>
            <a class="linkish" href="${caseDocs}">Cancel</a>
          </aside>`
        : `<div class="i-head__act"><a class="btn btn--quiet" href="${caseDocs}">Cancel</a></div>`}
    </header>

    <form class="nl-grid" data-loan-form novalidate>
      <div class="nl-main">
        <section class="panel nl-section" ${loan ? "hidden" : ""}>
          <div class="panel__head"><h2><span class="nl-n">01</span> Terms</h2><span>What was agreed</span></div>
          <div class="nl-fields">
            ${inputRow("reference", "Case reference", draft.reference, "Must begin SYN-. It is how the team finds the file.")}
            ${inputRow("principal", "Loan amount", draft.principal, "Principal before fees.")}
            ${inputRow("rate", "Note rate (%)", draft.rate, "For example 6.875.")}
            ${inputRow("payment", "Monthly payment", draft.payment, "Principal and interest.")}
            ${inputRow("term", "Term (months)", draft.term, "360 for thirty years.")}
            ${inputRow("closing", "Scheduled closing", draft.closing, "YYYY-MM-DD.")}
          </div>
          ${loan ? "" : `<div class="nl-submit"><button class="btn" type="submit" data-save-draft>Save terms only</button>
            <span class="fine">Add the Loan Estimate later.</span></div>`}
        </section>

        <section class="panel nl-section">
          <div class="panel__head"><h2><span class="nl-n">02</span> Loan Estimate</h2><span>The tolerance baseline</span></div>
          <div class="nl-fields">
            ${inputRow("issued", "Issued on", draft.issued, "YYYY-MM-DD.")}
            ${inputRow("apr", "Disclosed APR (%)", draft.apr, "As printed on the estimate.")}
            ${inputRow("financeCharge", "Finance charge", draft.financeCharge, "Total, in dollars.")}
            ${inputRow("amountFinanced", "Amount financed", draft.amountFinanced, "As printed on the estimate.")}
          </div>
          <table class="dt dt--fees">
            <caption class="sr-only">Loan Estimate fees</caption>
            <thead><tr><th>Fee</th><th>Section</th><th>Tolerance</th><th class="num">Estimate</th></tr></thead>
            <tbody>${draft.fees.map((fee, index) => `<tr>
              <td data-label="Fee">${esc(fee.label)}</td>
              <td data-label="Section" class="mono">${esc(fee.section)}</td>
              <td data-label="Tolerance">${esc(titleCase(fee.tolerance_category))}</td>
              <td data-label="Estimate" class="num"><input aria-label="${esc(fee.label)} amount" data-fee="${index}" value="${esc(fee.amount)}" inputmode="decimal"></td></tr>`).join("")}</tbody>
          </table>
          <p class="fine">These five fees are the supported synthetic template. Their classification comes from the server's own
            accepted sets; the estimate is not inferred from a document.</p>
        </section>

        <div id="loan-error" role="alert"></div>
        <div class="nl-submit">
          <button class="btn btn--primary" type="submit" data-create>${loan ? "Save Loan Estimate" : "Create with Loan Estimate"}</button>
          <span class="fine">No file is required. The server confirms when the entry is saved.</span>
        </div>
      </div>

      <aside class="nl-side">
        <section class="panel">
          <p class="panel__k">What happens after</p>
          <ol class="nl-steps">
            <li><span>1</span><p>Save the loan terms and record the Loan Estimate before reconciling.</p></li>
            <li><span>2</span><p>Upload the lender's Closing Disclosure from the case Documents tab.</p></li>
            <li><span>3</span><p>Reconcile. The server computes each tolerance and the cure.</p></li>
            <li><span>4</span><p>Request evidence if needed; prepare a correction; a different approver decides.</p></li>
          </ol>
        </section>
        <section class="panel panel--quiet">
          <p class="panel__k">Not in this step</p>
          <p class="fine">No Closing Disclosure, no reconciliation, no approval. Each is a separate action with its own server state.</p>
        </section>
      </aside>
    </form>
  </div>`);
  wire(loan);
}

export const toReference = (value) => value.toUpperCase();
export const validTerm = (value) => /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 600;

function readValue(id) { return document.querySelector(`#${id}`)?.value.trim() || ""; }

function setError(id, message) {
  const node = document.querySelector(`[data-error="${id}"]`);
  if (node) node.textContent = message || "";
  document.querySelector(`#${id}`)?.setAttribute("aria-invalid", String(Boolean(message)));
}

function wire(existing) {
  draft.fees.forEach((fee, index) => {
    document.querySelector(`[data-fee="${index}"]`)?.addEventListener("input", (event) => {
      draft.fees[index].amount = event.target.value.trim();
    });
  });
  document.querySelector("[data-loan-form]")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitting) return;
    const form = event.currentTarget;
    const termsOnly = event.submitter?.hasAttribute("data-save-draft");
    const errorBox = document.querySelector("#loan-error");
    errorBox.innerHTML = "";
    ["reference", "principal", "rate", "payment", "term", "closing", "issued", "apr", "financeCharge", "amountFinanced"].forEach((id) => setError(id, ""));
    const values = {
      reference: toReference(readValue("reference")), principal: readValue("principal"), rate: readValue("rate"),
      payment: readValue("payment"), term: readValue("term"), closing: readValue("closing"),
      issued: readValue("issued"), apr: readValue("apr"), financeCharge: readValue("financeCharge"),
      amountFinanced: readValue("amountFinanced"),
    };
    let invalid = false;
    if (!existing) {
      document.querySelector("#reference").value = values.reference;
      if (!/^SYN-[A-Z0-9-]{1,54}$/.test(values.reference)) { setError("reference", "Use a reference beginning SYN-."); invalid = true; }
      if (!(toMinor(values.principal) > 0)) { setError("principal", "Enter the loan amount."); invalid = true; }
      if (!Number(values.rate) || Number(values.rate) > 30) { setError("rate", "Enter a rate between 0 and 30."); invalid = true; }
      if (!(toMinor(values.payment) > 0)) { setError("payment", "Enter the monthly payment."); invalid = true; }
      if (!validTerm(values.term)) { setError("term", "Enter a whole number of months from 1 to 600."); invalid = true; }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(values.closing)) { setError("closing", "Use YYYY-MM-DD."); invalid = true; }
    }
    if (!termsOnly) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(values.issued)) { setError("issued", "Use YYYY-MM-DD."); invalid = true; }
      if (!Number(values.apr)) { setError("apr", "Enter the disclosed APR."); invalid = true; }
      if (!(toMinor(values.amountFinanced) > 0)) { setError("amountFinanced", "Enter the estimate's amount financed."); invalid = true; }
      if (!(toMinor(values.financeCharge) > 0)) { setError("financeCharge", "Enter the finance charge."); invalid = true; }
      draft.fees.forEach((fee, index) => {
        const wrong = !(toMinor(fee.amount) >= 0);
        invalid ||= wrong;
        document.querySelector(`[data-fee="${index}"]`)?.setAttribute("aria-invalid", String(wrong));
      });
    }
    if (invalid) {
      errorBox.innerHTML = notice("Check the marked fields", "<p>The case was not sent to the server.</p>", "bad");
      document.querySelector('[aria-invalid="true"]')?.focus();
      return;
    }

    const button = event.submitter || document.querySelector("[data-create]");
    const buttonLabel = button.textContent;
    submitting = true;
    const release = working(button);
    button.textContent = "Saving…";
    try {
      const body = {
        external_ref: values.reference,
        terms: {
          principal_minor: toMinor(values.principal),
          note_rate_pct: values.rate,
          payment_minor: toMinor(values.payment),
          term_months: Number(values.term),
          closing_date: values.closing,
        },
        ...(!termsOnly && { loan_estimate: {
          revision: 1,
          issued_on: values.issued,
          disclosed: {
            amount_financed_minor: toMinor(values.amountFinanced),
            apr_pct: values.apr,
            finance_charge_minor: toMinor(values.financeCharge),
          },
          fees: draft.fees.map((fee) => assertFee({
            fee_key: fee.fee_key,
            label: fee.label,
            section: fee.section,
            amount_minor: toMinor(fee.amount),
            tolerance_category: fee.tolerance_category,
            provider_choice: fee.provider_choice,
            payer: fee.payer,
            finance_charge: fee.finance_charge,
          })),
        } }),
      };
      const loan = existing
        ? await api.saveLoanEstimate(existing.loan_id, { expected_version: existing.version, loan_estimate: body.loan_estimate })
        : await api.createLoan(body);
      if (!form.isConnected) return;
      if (existing || termsOnly) {
        toast(existing ? "Loan Estimate saved on version " + loan.version : loan.external_ref + " created at version " + loan.version, "ok");
        location.hash = "#/loans/" + encodeURIComponent(loan.loan_id) + "/documents";
        return;
      }
      const id = loan.loan_id || loan.id;
      toast(`${values.reference} created at version ${loan.version || 1}`, "ok");
      sheet({
        title: "Case created on the server",
        body: `<p>${esc(values.reference)} is now at version ${esc(loan.version || 1)}. The Loan Estimate is the baseline.</p>
          <dl class="corr__figs">
            <div><dt>Case</dt><dd>${esc(loan.external_ref || values.reference)}</dd></div>
            <div><dt>Status</dt><dd>${esc(titleCase(loan.readiness || "collecting"))}</dd></div>
            <div><dt>Finance charge</dt><dd class="num">${esc(plainMoney(toMinor(values.financeCharge)))}</dd></div>
          </dl>
          <p>The next step is the lender's Closing Disclosure. Upload it from the case Documents tab; processing is watched against the server.</p>`,
        confirm: "Upload the disclosure",
        cancel: "Examine the case",
        onConfirm: async () => { location.hash = `#/loans/${id}/documents`; },
        onCancel: async () => { location.hash = `#/loans/${id}/examine`; },
      });
    } catch (error) {
      errorBox.innerHTML = errorNotice(error);
      if (error.code === "CLOSING_DATE_UNSUPPORTED") { setError("closing", error.message); document.querySelector("#closing")?.focus(); }
      if (error.code === "LOAN_REF_EXISTS") {
        setError("reference", "That case reference already exists in this organization.");
        document.querySelector("#reference")?.focus();
        errorBox.insertAdjacentHTML("beforeend", `<p class="fine">That case reference already exists in this organization. Change it and submit again.</p>`);
      }
      if (error.code === "PAYMENT_DOES_NOT_REPAY") { setError("payment", error.message); document.querySelector("#payment")?.focus(); }
      if (error.code === "STALE_VERSION" && existing) {
        errorBox.insertAdjacentHTML("beforeend", `<p><a href="#/loans/${esc(existing.loan_id)}/documents">Reread the case</a></p>`);
      }
      release?.();
      button.textContent = buttonLabel;
    } finally {
      submitting = false;
    }
  });
}
